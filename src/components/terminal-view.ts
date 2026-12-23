/**
 * Terminal View — active SSH session
 * Terminal (xterm.js) + inline suggestions + side panel
 * Wires xterm.js to SSH data stream via Tauri events.
 */

import type { IMarker } from "@xterm/xterm";
import { Terminal } from "@xterm/xterm";
import { TERMINAL_THEMES, getTerminalTheme, setTerminalTheme, nextTerminalTheme, TerminalTheme } from "../lib/theme";
import { getTerminalFontSize, getTerminalScrollback } from "../lib/terminal-prefs";
import { bindTerminalScrollback, buildTerminalOptions } from "../lib/terminal-options";
import { consumeOsc52 } from "../lib/osc52";
import { getReadingComfortState } from "../lib/reading-comfort";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SearchAddon, ISearchDecorationOptions } from "@xterm/addon-search";
import { listen } from "@tauri-apps/api/event";
import { basename, join } from "@tauri-apps/api/path";
import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import "@xterm/xterm/css/xterm.css";
import {
  Host,
  sshSend,
  sshResize,
  sshAuthRespond,
  touchHost,
  loadPlatformIndex,
  queryKb,
  openUrl,
  PlatformIndex,
  Command,
  ReplayCommand,
  replayList,
  sftpList,
  sftpDestinationExists,
  sftpTransfer,
  sftpCancel,
  sftpLocalList,
  sftpListFolder,
  sftpFolderDestination,
  type SftpDirection,
  getAppConfig,
} from "../lib/tauri-api";
import { ReplaySaveDialog } from "./replay-save-dialog";
import { substitute } from "../lib/replay";
import { escHtml } from "../lib/format";
import { log, LogTag } from "../lib/logger";
import { isSameConnectAccount } from "../lib/ssh-link";
import { showToast } from "../lib/toast";
import { LineTracker } from "../lib/line-tracker";
import { isLivePagerFooter, isPagerFooter } from "../lib/interactive-detection";
import { SuggestionController } from "../lib/suggestion-controller";
import { decidePaste, framePaste } from "../lib/paste-gate";
import { capturePasteSink, pasteSinkHolds, readClipboardForPaste, type PasteContext, type PasteSink } from "../lib/paste-sink";
import { confirmPasteText } from "../lib/paste-confirm-dialog";
import { Dropdown, type DropdownAnchor } from "../lib/dropdown";
import { GhostText } from "../lib/ghost-text";
import {
  DOCKED_WIDTH_MAX,
  DOCKED_WIDTH_MIN,
  applySidePanelAction,
  clearSidePanelNetboxHost,
  closeSidePanel,
  getSidePanelState,
  refreshSidePanelNetbox,
  releaseSidePanelNetboxSession,
  retrySidePanelNetbox,
  setSidePanelDockedWidth,
  setSidePanelError,
  setSidePanelMode,
  setSidePanelNetboxHost,
  setSidePanelSnapshot,
  setPanelUndocked,
  subscribeSidePanel,
  type SidePanelSnapshot,
  type SidePanelState,
  type FilesTransfer,
  type FilesTreeState,
} from "../lib/side-panel";
import { chooseFileConflict, type FileConflictChoice } from "../lib/file-conflict-dialog";
import { remoteChildPath } from "../lib/remote-path";
import { detectPlatform } from "../lib/updater";
import { isNetboxHost } from "../lib/netbox-host";
import { renderSidePanel, type SidePanelHandlers } from "../lib/side-panel-render";
import { refreshValidation } from "../lib/validation-cache";
import { stripAnsi } from "../lib/ansi";
import { StreamingTextDecoder } from "../lib/stream-decoder";
import { SessionChannel, TauriTransport, type SessionEvent } from "../lib/session-channel";
import {
  AUTO_RECONNECT_MAX_ATTEMPTS,
  AutoReconnector,
  type AutoReconnectStatus,
} from "../lib/auto-reconnect";
import { isLiveSession, type SessionLifecycle } from "../lib/duplicate-session";
import { AuthInputCollector } from "../lib/auth-input";
import { ariaKeyShortcuts, ctrlByteForCombo, matches, resolvedCombo } from "../lib/shortcuts";
  import { confirmDialog } from "../lib/confirm-dialog";
  import { openModal } from "../lib/modal";
import { tofuRespond } from "../lib/tauri-api";
import { icons } from "../lib/icons";
import { getGhostTextEnabled, setGhostTextEnabled } from "../lib/ghost-text-pref";
import {
  getTimestampsEnabled,
  setTimestampsEnabled,
  getTimestampFormat,
  formatTimestamp,
  TimestampGutter,
} from "../lib/timestamps";
import { getAutoCopyEnabled, setAutoCopyEnabled } from "../lib/auto-copy";
import { OutputHighlighter } from "../lib/output-highlighter";
import { rulesForPlatform, type HighlightRule } from "../lib/highlight-rules";
import { RetroHighlighter, RetroHighlightScheduler, forwardPaintStart } from "../lib/retro-highlight";
import { getOutputHighlightEnabled, setOutputHighlightEnabled } from "../lib/output-highlight";
import { initContextMenu } from "../lib/a11y";
import { readStorage, writeStorage } from "../lib/storage";
import { TerminalEvents } from "../lib/terminal-events";

function validLocalTransferName(name: string): boolean {
  const invalidWindowsName = detectPlatform() === "windows" &&
    (/[:<>"|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name));
  return !!name && name !== "." && name !== ".." && !/[/\\\0]/.test(name) && !invalidWindowsName;
}
import { getTerminalEvents, loadTerminalEvents } from "../lib/terminal-event-rules";

declare global {
  interface Window {
    __comndTerminal?: Terminal;
  }
}

/**
 * Minimal private-API seam into xterm v5 internals. There is no public API to
 * force a char-size re-measure after the web font loads (xterm only re-measures
 * on resize / option change / DPR change). `_core._charSizeService` is stable
 * across xterm 5.x and FitAddon itself reaches into `_core`; optional chaining
 * degrades to today's behavior if a future version moves it.
 */
interface XtermCoreSeam {
  _core?: { _charSizeService?: { measure(): void } };
}

// Secret provider display names (connect progress, chunk 10)
const PROVIDER_NAMES: Record<string, string> = { proton: "Proton Pass" };

// Scrollback search highlight colors — xterm requires opaque #RRGGBB.
function accentWithAlpha(color: string, alpha: number): string {
  const c = color.trim() || "#22C55E";
  let r = 0, g = 0, b = 0;
  if (c.startsWith("#")) {
    let h = c.slice(1);
    if (h.length === 3) h = h.split("").map((x) => x + x).join("");
    r = parseInt(h.slice(0, 2), 16);
    g = parseInt(h.slice(2, 4), 16);
    b = parseInt(h.slice(4, 6), 16);
  } else {
    const m = c.match(/\d+/g);
    if (m && m.length >= 3) { r = +m[0]; g = +m[1]; b = +m[2]; }
  }
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// Tinted from the active theme's --color-accent so highlights echo the theme.
function getSearchDecorations(): ISearchDecorationOptions {
  const accent = getComputedStyle(document.documentElement).getPropertyValue("--color-accent");
  return {
    matchBackground: accentWithAlpha(accent, 0.3),
    activeMatchBackground: accentWithAlpha(accent, 0.6),
    matchOverviewRuler: accentWithAlpha(accent, 0.7),
    activeMatchColorOverviewRuler: accentWithAlpha(accent, 1),
  };
}

// Ambient chrome tint per platform mode
const MODE_TINTS: Record<string, string> = {
  "cisco-iosxe": "var(--color-platform-tint-iosxe)",
  "cisco-nxos": "var(--color-platform-tint-nxos)",
  "juniper-junos": "var(--color-platform-tint-junos)",
  "f5-tmos": "var(--color-platform-tint-tmos)",
  "linux-bash": "var(--color-platform-tint-bash)",
  "config": "var(--color-platform-tint-iosxe)",
  "exec": "var(--color-platform-tint-iosxe)",
  "enable": "var(--color-platform-tint-iosxe)",
  "configure": "var(--color-platform-tint-nxos)",
  "bash": "var(--color-platform-tint-bash)",
  "tmsh": "var(--color-platform-tint-tmos)",
};

// Auto-suggestion toggle — persisted, synced across tabs via window event
const SUGGESTIONS_KEY = "comnd-suggestions";

function getSuggestionsEnabled(): boolean {
  return readStorage(SUGGESTIONS_KEY) === "1";
}

function setSuggestionsEnabled(enabled: boolean): void {
  writeStorage(SUGGESTIONS_KEY, enabled ? "1" : "0");
  window.dispatchEvent(new CustomEvent("comnd:suggestions", { detail: enabled }));
}

interface ConnectProgress {
  stage: string;
  error?: string;
}

/** Snapshot the terminal controls menu paints from the active session. */
export interface TerminalControlState {
  timestamps: boolean;
  suggestions: boolean;
  ghostText: boolean;
  autoCopy: boolean;
  highlight: boolean;
  /** False when the host has no highlighter profile, so the toggle is a no-op. */
  highlightAvailable: boolean;
  theme: TerminalTheme;
}

function remoteParentPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash <= 0 ? "/" : path.slice(0, slash);
}

function isRemotePathWithin(path: string, rootPath: string): boolean {
  return rootPath === "/"
    ? path.startsWith("/")
    : path === rootPath || path.startsWith(`${rootPath}/`);
}

export class TerminalView {
  private root: HTMLElement | null = null;
  private terminal: Terminal | null = null;
  private fitAddon: FitAddon | null = null;
  private searchAddon: SearchAddon | null = null;
  private searchSubscribers = new Set<(count: number) => void>();
  /** Set by the app: the controls menu owns the search field. */
  onOpenSearchCb: (() => void) | null = null;
  private onDetachCb: () => void;
  private onDisconnectCb: () => void;
  private onSessionDiedCb: () => void;
  /** The transport dropped but the tab must survive for Reconnect. */
  private onConnectionLostCb: () => void;
  private onRequestCloseCb: () => void;
  /** Open a session to a cabled peer the NetBox tab matched to a host. */
  private onConnectHostCb: (hostId: string) => void;
  private replayItems: ReplayCommand[] = [];
  /** True only for the tab whose session owns the app-wide panel (ADR-013):
   *  every tab stays mounted, so exactly one may publish panel content. */
  private panelActive = false;
  private events: TerminalEvents | null = null;
  private panelUnsubscribe: (() => void) | null = null;
  private panelHandlers: SidePanelHandlers | null = null;
  private panelSettleKey = "";
  private panelWasOpen = false;
  /** Invalidates a Replay load whose session stopped owning the panel. */
  private replayLoadSeq = 0;
  private filesLoadSeq = 0;
  private filesPath: string | null = null;
  private filesTreeSessionId: number | null = null;
  private filesTreeGeneration = 0;
  private filesTree: FilesTreeState | null = null;
  private filesTransfer: FilesTransfer | null = null;
  private filesPreparing = false;
  private filesConflictChoice: FileConflictChoice | null = null;
  private filesFolderConflictChoice: FileConflictChoice | null = null;
  private filesFolder: { id: string; cancelled: boolean; active: boolean; cancelSent: boolean; abort: AbortController } | null = null;
  private filesNavigationSeq: number | null = null;
  private filesPendingUploadRefresh = new Set<string>();
  private filesRegisteredSessionId: number | null = null;
  private shortcutsChangeHandler: (() => void) | null = null;
  private renderedPanelSnapshot: SidePanelSnapshot | null = null;
  private sidebarResizing = false;
  private host: Host | null = null;
  private channel: SessionChannel;
  private progress: ConnectProgress = { stage: "" };
  /** Interactive auth (issue #12): password-auth host with no stored
   * password — the device's prompt is answered in the real terminal. */
  private authInteractive = false;
  private authInput = new AuthInputCollector();
  /** Set on user cancel/teardown so a late backend rejection doesn't
   * flash an error overlay on an already-abandoned view. */
  private connectCancelled = false;
  /** Session whose stalled send has already been reported. A new session id is
   *  a new stall surface; the latch clears only on a successful send from the
   *  same session (issue #190). */
  private stalledSessionId: number | null = null;
  private status: SessionLifecycle = "connecting";
  /** Observer for status transitions (the app's live-session count). */
  onStatusChange: ((status: SessionLifecycle) => void) | null = null;
  /** Observer for detected-mode changes (the session tab's description). */
  onModeChange: ((mode: string) => void) | null = null;
  /** Observer for the six controls' state (an open controls menu). */
  onControlsChange: (() => void) | null = null;
  /** One-shot observer fired after the first successful connection in this view. */
  onConnectedOnce: (() => void) | null = null;

  // Line/prompt tracking & suggestion pipeline (controller owns buffer/engine)
  private tracker: LineTracker;
  private controller: SuggestionController;
  private ghostText: GhostText | null = null;
  private dropdown: Dropdown | null = null;
  private platformIndex: PlatformIndex | null = null;
  private currentMode = "";
  private outputBuffer: string[] = [];
  /** One decoder per session so split UTF-8 codepoints survive the chunk seam. */
  private outputDecoder = new StreamingTextDecoder();
  /**
   * Reconnect keeps the previous scrollback, so the new session's first output
   * gets a separator between the two. Set by reconnect(), consumed by the
   * first connected-phase output chunk (issue #282).
   */
  private reconnectSeparatorPending = false;
  /** Issue #329: retries a `connection_lost` drop on a fixed backoff. */
  private reconnectLoop: AutoReconnector;
  /** Cached global setting; refreshed when a session connects and by the
   *  Settings toggle's `comnd:auto-reconnect` event. */
  private autoReconnectEnabled = true;
  private autoReconnectChangeHandler: ((e: Event) => void) | null = null;
  private fontSize = getTerminalFontSize();

  private resizeObserver: ResizeObserver | null = null;
  private ctrlWHandler: ((e: KeyboardEvent) => void) | null = null;
  private themeChangeHandler: (() => void) | null = null;
  private fontChangeHandler: (() => void) | null = null;
  private unbindScrollback: (() => void) | null = null;
  private readingComfortHandler: (() => void) | null = null;
  private timestampsChangeHandler: (() => void) | null = null;
  private timestampsFormatHandler: (() => void) | null = null;
  private timestampGutter: TimestampGutter | null = null;
  private suggestionsEnabled = false;
  private suggestionsChangeHandler: (() => void) | null = null;
  private ghostTextChangeHandler: (() => void) | null = null;
  private autoCopyChangeHandler: (() => void) | null = null;
  private outputHighlighter: OutputHighlighter | null = null;
  private highlightChangeHandler: ((e: Event) => void) | null = null;
  private retroHighlighter: RetroHighlighter | null = null;
  private retroScheduler: RetroHighlightScheduler | null = null;
  private highlightRules: readonly HighlightRule[] = [];
  private retroColumns: number | null = null;
  private retroResizeTimer: number | null = null;
  /**
   * Row where the next parsed output write starts, tracked by a marker rather
   * than a saved number: scrollback trim and a column reflow renumber rows, and
   * a marker moves with the line it tracks. Writes queue and parse later, so a
   * marker registered at enqueue time would point at an earlier queued chunk's
   * row; this one is re-registered after each parsed write.
   */
  private writeStartMarker: IMarker | null = null;
  /** xterm buffer/write-parsed listeners that drive interactive suppression. */
  private bufferChangeSubscription: { dispose: () => void } | null = null;
  private writeParsedSubscription: { dispose: () => void } | null = null;
  private pagerCheckTimer: number | null = null;
  /** Teardown for an open first-connect host-key (TOFU) confirm dialog. */
  private tofuDialogClose: (() => void) | null = null;
  /** Teardown for the multi-line paste confirmation, if one is open. */
  private pasteDialogClose: (() => void) | null = null;

  // Right-click context menu (terminal area)
  private ctxMenuEl: HTMLDivElement | null = null;
  private ctxOutsideHandler: ((e: MouseEvent) => void) | null = null;
  private ctxEscapeHandler: ((e: KeyboardEvent) => void) | null = null;

  constructor(
    onDetach: () => void,
    onDisconnect: () => void,
    onSessionDied: () => void,
    onConnectionLost: () => void,
    onRequestClose: () => void,
    onConnectHost: (hostId: string) => void,
  ) {
    this.onDetachCb = onDetach;
    this.onDisconnectCb = onDisconnect;
    this.onSessionDiedCb = onSessionDied;
    this.onConnectionLostCb = onConnectionLost;
    this.onRequestCloseCb = onRequestClose;
    this.onConnectHostCb = onConnectHost;
    this.channel = new SessionChannel(new TauriTransport());
    this.channel.on((e) => this.handleSessionEvent(e));
    this.reconnectLoop = new AutoReconnector({
      attempt: () => {
        void this.reconnect(true);
      },
      onChange: (state) => this.renderReconnectState(state),
    });
    // The Settings toggle persists through Rust and announces the new value;
    // caching it here keeps a drop on a live session honouring the setting.
    this.autoReconnectChangeHandler = (e: Event) => {
      const enabled = (e as CustomEvent<boolean>).detail;
      if (typeof enabled !== "boolean") return;
      this.autoReconnectEnabled = enabled;
      // Turning the setting off stops any retry already scheduled. The banner
      // stays, so the session is still one click from a manual Reconnect.
      if (enabled) return;
      const wasLooping = this.reconnectLoop.looping;
      this.reconnectLoop.cancel();
      if (wasLooping) this.showDisconnectBanner("connection_lost");
    };
    window.addEventListener("comnd:auto-reconnect", this.autoReconnectChangeHandler);
    this.tracker = new LineTracker(
      (mode) => {
        this.currentMode = mode;
        this.controller.setMode(mode);
        this.updateModeDisplay(mode);
        log.info(LogTag.Prompt, `Mode changed: ${mode}`);
      },
      () => {
        this.controller.onPromptDetected();
      },
      () => {
        this.controller.onSecretPromptDetected();
      },
    );
    this.controller = new SuggestionController({
      send: (data) => this.sendData(data),
      tracker: this.tracker,
      ghost: () => this.ghostText,
      dropdown: () => this.dropdown,
      sidebar: {
        detail: (cmd) => this.updateSidebarDetail(cmd),
        placeholder: () => this.updateSidebarPlaceholder(),
      },
      ui: {
        isSidebarOpen: () => getSidePanelState().open,
        dismissSidebar: () => closeSidePanel(),
        toggleSuggestions: () => setSuggestionsEnabled(!getSuggestionsEnabled()),
      },
      // Registry-resolved Ctrl+Space byte (plan 058 phase 4): a rebind to
      // another single-Ctrl combo changes the byte the routing layer
      // claims; a combo with no control byte makes the binding inert.
      suggestionsToggleByte: () => ctrlByteForCombo(resolvedCombo("toggle-suggestions")),
      onCommandSubmitted: () => this.events?.noteCommand(),
    });
  }

  private $<T extends HTMLElement = HTMLElement>(sel: string): T | null {
    return this.root?.querySelector(sel) as T | null;
  }

  private initTerminal() {
    if (this.terminal) return;
    this.terminal = new Terminal(buildTerminalOptions({
      fontSize: this.fontSize,
      scrollback: getTerminalScrollback(),
      theme: TERMINAL_THEMES[getTerminalTheme()],
    }));
    this.fitAddon = new FitAddon();
    this.terminal.loadAddon(this.fitAddon);
    this.terminal.loadAddon(new WebLinksAddon((_event, uri) => {
      openUrl(uri).catch(() => {});
    }));

    // Scrollback search — per-terminal instance, highlights matches + reports count
    this.searchAddon = new SearchAddon();
    this.terminal.loadAddon(this.searchAddon);
    this.searchAddon.onDidChangeResults(({ resultCount }) => {
      for (const cb of this.searchSubscribers) cb(resultCount);
    });
    // After every addon: xterm probes OSC handlers newest-first, so this must
    // be the last registration to keep remote output off the clipboard.
    consumeOsc52(this.terminal);

    const termContainer = this.$(".tv-terminal")!;
    this.terminal.open(termContainer);
    // One paste gate for every route (ADR-031). Capture phase on the outer
    // element runs before xterm's textarea handler, and stopping the event
    // keeps xterm from transmitting the text before the gate has decided.
    // Ctrl+V reaches the same gate through pasteClipboard(); the context menu
    // and middle-click use the native paste event this listener catches.
    termContainer.addEventListener("paste", (e) => this.handlePasteEvent(e), true);
    termContainer.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
    termContainer.addEventListener("drop", (e) => this.handleDropEvent(e), true);
    this.events = new TerminalEvents(this.terminal, () => this.refreshEventsPanel());
    if (import.meta.env.MODE === "smoke") {
      window.__comndTerminal = this.terminal;
    }
    this.timestampGutter = new TimestampGutter(this.terminal);
    this.retroHighlighter = new RetroHighlighter(this.terminal);
    this.retroColumns = this.terminal.cols;
    this.anchorWriteStart();
    this.retroScheduler = new RetroHighlightScheduler(
      () => this.applyRetroHighlight(),
      () => this.clearHighlights(),
      getOutputHighlightEnabled(),
    );
    this.syncTerminalChrome();
    this.syncTimestamps();
    this.syncSuggestions();
    this.syncGhostText();
    this.syncReadingComfort();
    // Stays: ssh_connect reads cols/rows from this grid, and the observer's
    // first callback lands after this frame.
    this.fitAddon.fit();

    // One observer owns every refit (issue #193). The container's content box
    // moves on window resize, the nav splitter, the sidebar's open/close/drag
    // and the timestamps gutter; the screen's box moves when the cell metrics
    // change (terminal font size, Reading Comfort's line height / letter
    // spacing). Either one goes through fit() → onResize → ssh_resize, the one
    // resize path ADR-003 allows.
    this.resizeObserver = new ResizeObserver(() => this.refit());
    this.resizeObserver.observe(termContainer);
    const screenEl = termContainer.querySelector(".xterm-screen");
    if (screenEl) this.resizeObserver.observe(screenEl);

    // xterm measures char size synchronously at open() (above). On the first
    // session per app launch that can land before the JetBrains Mono web font
    // is loaded, so rows are sized to fallback-metric heights and clip JBM's
    // taller glyphs (each row div is overflow:hidden). xterm never re-measures
    // on font load, and a plain fit() here would be a no-op — proposeDimensions()
    // divides by the stale css.cell.height and proposes identical rows. Force a
    // re-measure once fonts are ready: measure() fires onCharSizeChange → the
    // renderer rewrites row boxes + cell dimensions, then fit() rightsizes rows
    // (and the PTY via onResize). The startup document.fonts.load() in main.ts
    // guarantees this gate actually waits for the JBM download. Skipped where
    // the FontFaceSet API is absent (e.g. jsdom test environment) — there is no
    // web-font race to guard against there.
    void document.fonts?.ready.then(() => {
      if (!this.terminal || !this.fitAddon) return; // disposed before fonts resolved
      // Stays: measure() re-reads the loaded font, which no observer callback
      // can do — the observer only sees the size change that follows it.
      (this.terminal as unknown as XtermCoreSeam)?._core?._charSizeService?.measure();
      this.fitAddon.fit();
    });

    this.fontChangeHandler = () => this.applyFontSize(getTerminalFontSize());
    window.addEventListener("comnd:terminal-font-size", this.fontChangeHandler);
    this.unbindScrollback = bindTerminalScrollback(this.terminal);
    this.readingComfortHandler = () => this.syncReadingComfort();
    window.addEventListener("comnd:reading-comfort", this.readingComfortHandler);

    // Ghost text is anchored to the cursor — reposition on buffer scroll.
    // Dropdown is transient: hide it on scroll (PSReadLine ListView model).
    this.terminal.onScroll(() => this.ghostText?.reposition());
    // Output that moves the prompt (a `clear`, a repaint, a line wrapping)
    // moves the dropdown with it; render frames are where the cursor visibly
    // lands, and the list is only measured while it is open.
    this.terminal.onRender(() => this.dropdown?.reposition());

    // Interactive-program state. xterm owns the alternate-buffer transition,
    // so the terminal event is authoritative for full-screen programs
    // (top/nano/vim/less) on every platform, including bash. Pager footers are
    // read from rendered lines rather than the raw chunk: a device erases
    // `--More--` with backspaces and repaints, and the buffer has already
    // resolved those moves.
    this.bufferChangeSubscription = this.terminal.buffer.onBufferChange(() => {
      const term = this.terminal;
      if (!term) return;
      this.tracker.setFullScreenActive(term.buffer.active.type === "alternate");
    });
    this.writeParsedSubscription = this.terminal.onWriteParsed(() => {
      // Also covers writes that do not come through the output path (auth
      // banner, reconnect separator), so the next chunk's start row is exact.
      this.anchorWriteStart();
      this.schedulePagerCheck();
    });
    const viewport = termContainer.querySelector(".xterm-viewport");
    viewport?.addEventListener("scroll", () => {
      this.ghostText?.reposition();
      this.dropdown?.hide();
    });

    // xterm.js resize event → send PTY resize to remote
    this.terminal.onResize(({ cols, rows }) => {
      // A reflow renumbers rows; re-anchor so the next chunk starts here.
      this.anchorWriteStart();
      this.handleRetroResize(cols);
      if (this.sidebarResizing) return;
      if (this.channel.state === "connected" && this.channel.sessionId) {
        sshResize(this.channel.sessionId, cols, rows).catch(() => {});
      }
    });

    // Auto-copy on selection — scoped to this terminal instance only; fires as
    // the in-terminal selection changes. Native DOM selection elsewhere is a
    // separate state and never reaches here.
    this.terminal.onSelectionChange(() => {
      if (!getAutoCopyEnabled()) return;
      const selection = this.terminal?.getSelection();
      if (selection) navigator.clipboard.writeText(selection).catch(() => {});
    });

    // Ctrl+C copy / Ctrl+V paste — intercept before xterm processes them
    this.terminal.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      // Ctrl+C with selection → copy to clipboard
      if (e.ctrlKey && e.key === "c" && e.type === "keydown") {
        if (this.terminal?.getSelection()) {
          this.copySelection();
          return false; // prevent xterm from sending \x03
        }
        // No selection — let xterm send \x03 (interrupt)
        return true;
      }

      // Ctrl+V → read clipboard and send to SSH manually
      if (e.ctrlKey && e.key === "v" && e.type === "keydown") {
        e.preventDefault(); // block browser paste event to avoid double-paste
        this.pasteClipboard();
        return false; // block xterm from also processing this key
      }

      // Scrollback search — resolved through the shortcut registry
      // (terminal scope, default Ctrl+Shift+F). Ctrl+C/Ctrl+V above stay
      // hardcoded: fixed semantics (spec 11). Scope filtering means global
      // actions never fire from this handler.
      if (e.type === "keydown" && matches(e, "terminal") === "scrollback-search") {
        e.preventDefault();
        this.onOpenSearchCb?.();
        return false;
      }

      // Resume suggestions after a wrong interactive detection (terminal
      // scope, default Ctrl+Shift+S). The chord is swallowed so the remote
      // never sees it; the shadow buffer is kept.
      if (e.type === "keydown" && matches(e, "terminal") === "resume-suggestions") {
        e.preventDefault();
        this.controller.resumeSuggestions();
        return false;
      }

      // Side-panel toggle (terminal scope, default Ctrl+Shift+B) — the byte is
      // swallowed here and the action runs from the app's window listener, so
      // exactly one owner reacts and the remote never sees the keystroke. The
      // app handles it because the panel is app-wide (ADR-013).
      if (e.type === "keydown" && matches(e, "terminal") === "toggle-side-panel") {
        return false;
      }

      // The nav toggle is global (default Ctrl+Shift+N) and runs from the
      // app's window listener. Swallow the byte here too: otherwise xterm
      // encodes it as a control byte and the remote shell receives it as
      // Ctrl+N while the nav also collapses.
      if (e.type === "keydown" && matches(e, "global") === "toggle-nav") {
        return false;
      }

      return true; // let all other keys through
    });

    // Wire keystroke input → SSH + shadow buffer (shadow buffer model: no
    // local echo). During interactive auth (issue #12) keystrokes answer the
    // device's prompt instead — no shadow buffer, no suggestions, no echo.
    this.terminal.onData((data) => {
      // Any keystroke once the drop banner is up cancels automatic retries
      // (issue #329); the key itself is still processed below.
      if (this.reconnectLoop.looping) this.stopAutoReconnect();
      if (this.authInteractive) this.authKeyIn(data);
      else this.controller.keyIn(data);
    });
  }

  /** Coalesce rendered-line sampling across a burst's write callbacks. */
  private schedulePagerCheck(): void {
    if (this.pagerCheckTimer !== null) window.clearTimeout(this.pagerCheckTimer);
    this.pagerCheckTimer = window.setTimeout(() => {
      this.pagerCheckTimer = null;
      this.checkPagerFooter();
    }, 20);
  }

  /**
   * Arm the pager state only while the pager still owns the cursor. A footer
   * above a later non-empty line is stale: the pager has already printed the
   * next page or returned to a prompt, and re-arming on it would suppress the
   * user's typing.
   */
  private checkPagerFooter(): void {
    const term = this.terminal;
    if (!term) return;
    const buffer = term.buffer.active;
    const cursorRow = buffer.baseY + buffer.cursorY;
    const lineAt = (row: number) => buffer.getLine(row)?.translateToString(true) ?? "";
    const cursorLine = lineAt(cursorRow);
    let nearestAbove: string | null = null;
    // Only look above a blank cursor row. A non-blank row is a prompt or the
    // next page; a footer above it is stale and must not re-arm suppression.
    if (!isPagerFooter(cursorLine) && !cursorLine.trim()) {
      for (let row = cursorRow - 1; row >= buffer.viewportY; row--) {
        const line = lineAt(row);
        if (!line.trim()) continue;
        nearestAbove = line;
        break;
      }
    }
    if (isLivePagerFooter(cursorLine, nearestAbove)) this.tracker.notePagerFooter();
  }

  /**
   * Send data to the current session (no-op when not connected).
   *
   * Fire-and-forget on the keystroke path: never await a send, so a stalled
   * one cannot delay or reorder later keystrokes. A rejection is reported
   * once per stall; the Rust command bounds the send (ADR-020), so a wedged
   * session rejects within the 2-second budget instead of hanging silently.
   */
  private sendData(data: string) {
    if (this.channel.state === "connected" && this.channel.sessionId) {
      const sessionId = this.channel.sessionId;
      void sshSend(sessionId, data).then(
        () => {
          if (this.stalledSessionId === sessionId) this.stalledSessionId = null;
        },
        (error: unknown) => {
          this.reportSendStall(sessionId, error);
        },
      );
    }
  }

  /** Log and toast one stalled send per stall, not one per keystroke. */
  private reportSendStall(sessionId: number, error: unknown) {
    // A completion from a torn-down or replaced session must not raise a toast
    // for whatever is on screen now.
    if (this.channel.sessionId !== sessionId || this.channel.state !== "connected") return;
    if (this.stalledSessionId === sessionId) return;
    this.stalledSessionId = sessionId;
    const message =
      typeof error === "string" && error.trim()
        ? error
        : "SSH send stalled: the connection stopped accepting input; some input may already have been sent.";
    log.error(LogTag.Ssh, message);
    showToast(message, "error", 8000);
  }

  /**
   * Keystroke during interactive auth (issue #12): no SSH channel exists
   * yet, so input assembles locally and crosses IPC once per prompt
   * (Enter) via ssh_auth_respond. Nothing is echoed, logged, or fed to
   * the shadow buffer — the backend hands answers straight to the auth
   * loop. The normal post-connect keystroke path (keyIn) is untouched.
   */
  private authKeyIn(data: string) {
    const r = this.authInput.feed(data);
    if (r.kind === "submit") {
      const sid = this.channel.sessionId;
      if (sid != null) sshAuthRespond(sid, r.responses).catch(() => {});
    } else if (r.kind === "cancel") {
      void this.cancelConnect();
    }
  }

  // ─── Clipboard ───────────────────────────────────────────────────

  /** Copy terminal selection to clipboard (no-op without a selection). */
  private copySelection() {
    const selection = this.terminal?.getSelection();
    if (!selection) return;
    void navigator.clipboard.writeText(selection);
    this.terminal?.clearSelection();
  }

  /** Open the save dialog with the current terminal selection. */
  private addSelectionToReplay() {
    const selection = this.terminal?.getSelection();
    if (!selection) return;
    this.terminal?.clearSelection();
    new ReplaySaveDialog(selection, this.host?.platform ?? "linux-bash", () => {
      if (getSidePanelState().open && getSidePanelState().mode === "replay") void this.showReplayPanel();
    }).open();
  }

  /**
   * One gate for every paste route (ADR-031). The line-break test runs once,
   * on the clipboard text: a single-line paste goes straight through, while
   * any CR or LF opens the editable confirmation modal. Send transmits the
   * box contents exactly as they stand, edited or not.
   */
  private routePaste(
    text: string,
    sink: PasteSink | null = capturePasteSink(this.pasteContext()),
  ) {
    if (decidePaste(text) === "direct") {
      this.sendPastedText(text, sink);
      return;
    }
    // The dialog owns the only paste in flight; a second confirmed paste
    // replaces it rather than stacking dialogs.
    this.closePasteDialog();
    this.pasteDialogClose = confirmPasteText({
      text,
      onSend: (edited) => {
        this.pasteDialogClose = null;
        this.sendPastedText(edited, sink);
      },
      onCancel: () => {
        this.pasteDialogClose = null;
      },
    });
  }

  /**
   * The input context right now. It is captured when the paste starts because
   * the remote can move from a secret or auth prompt to a shell prompt while
   * the clipboard read or the confirmation is in flight.
   */
  private pasteContext(): PasteContext {
    return {
      connected: this.channel.state === "connected" && this.channel.sessionId != null,
      secret: this.controller.isSecretInputActive,
      auth: this.authInteractive,
    };
  }

  /** The decision's transmit step: the only sink either paste route reaches. */
  private sendPastedText(text: string, sink: PasteSink | null) {
    // No sink means nothing accepts input; keep the historical silent no-op.
    if (sink === null) return;
    if (!pasteSinkHolds(sink, this.pasteContext())) {
      this.discardStalePaste();
      return;
    }
    if (sink === "auth") {
      this.authKeyIn(text);
      return;
    }
    // xterm framed every paste this way; framing is transport-level, so the
    // shadow buffer still receives the plain text. A secret prompt is framed
    // by the same rule and the controller still skips buffering it.
    const wire = framePaste(text, this.terminal?.modes?.bracketedPasteMode === true);
    this.controller.paste(text, wire);
  }

  /** The prompt or session changed while the dialog was open: send nothing. */
  private discardStalePaste() {
    showToast(
      "Paste discarded: the session or prompt changed while the dialog was open.",
      "error",
      6000,
    );
  }

  private closePasteDialog() {
    if (!this.pasteDialogClose) return;
    this.pasteDialogClose();
    this.pasteDialogClose = null;
  }

  private handlePasteEvent(e: ClipboardEvent) {
    // Stop xterm before it reads the clipboard or transmits: its textarea
    // handler would otherwise reach onData and bypass the gate.
    e.preventDefault();
    e.stopImmediatePropagation();
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (text) this.routePaste(text);
  }

  private handleDropEvent(e: DragEvent) {
    e.preventDefault();
    e.stopImmediatePropagation();
    const text = e.dataTransfer?.getData("text/plain")
      || e.dataTransfer?.getData("Text")
      || "";
    if (text) this.routePaste(text);
  }

  /** Read the clipboard and route it through the paste gate. */
  private pasteClipboard() {
    void readClipboardForPaste({
      // Captured at the key press: the prompt can change while the read is
      // in flight, and Send must not reclassify the text.
      capture: () => capturePasteSink(this.pasteContext()),
      read: () => navigator.clipboard.readText(),
      route: (text, sink) => this.routePaste(text, sink),
    });
  }

  // ─── Context menu ────────────────────────────────────────────────

  private showContextMenu(x: number, y: number) {
    this.hideContextMenu();
    const items = [
      { label: "Copy", enabled: !!this.terminal?.getSelection(), action: () => this.copySelection() },
      { label: "Paste", enabled: this.channel.state === "connected", action: () => this.pasteClipboard() },
      {
        label: "Add to Command Replay",
        enabled: !!this.terminal?.getSelection(),
        action: () => this.addSelectionToReplay(),
      },
    ];

    const menu = document.createElement("div");
    menu.className = "context-menu";
    for (const item of items) {
      const el = document.createElement("div");
      el.className = item.enabled ? "ctx-item" : "ctx-item ctx-disabled";
      el.textContent = item.label;
      if (item.enabled) {
        el.addEventListener("click", () => {
          this.hideContextMenu();
          item.action();
          this.terminal?.focus();
        });
      }
      menu.appendChild(el);
    }
    document.body.appendChild(menu);
    initContextMenu(menu, () => this.hideContextMenu());

    // Keep the menu on screen
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.min(x, window.innerWidth - rect.width - 4)}px`;
    menu.style.top = `${Math.min(y, window.innerHeight - rect.height - 4)}px`;
    this.ctxMenuEl = menu;

    this.ctxOutsideHandler = (e: MouseEvent) => {
      if (!this.ctxMenuEl?.contains(e.target as Node)) this.hideContextMenu();
    };
    document.addEventListener("mousedown", this.ctxOutsideHandler);
    // Capture phase so Escape closes the menu before xterm sees it
    this.ctxEscapeHandler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        this.hideContextMenu();
      }
    };
    document.addEventListener("keydown", this.ctxEscapeHandler, true);
  }

  private hideContextMenu() {
    this.ctxMenuEl?.remove();
    this.ctxMenuEl = null;
    if (this.ctxOutsideHandler) {
      document.removeEventListener("mousedown", this.ctxOutsideHandler);
      this.ctxOutsideHandler = null;
    }
    if (this.ctxEscapeHandler) {
      document.removeEventListener("keydown", this.ctxEscapeHandler, true);
      this.ctxEscapeHandler = null;
    }
    // Menu had focus (ARIA pattern) — return it to the terminal
    this.terminal?.focus();
  }

  /**
   * Live scrollback search, driven by the controls menu's field. An empty
   * query clears the marks it left behind.
   */
  search(query: string, direction: 1 | -1 = 1): void {
    if (!this.searchAddon) return;
    if (!query) {
      // clearDecorations() drops the stored results without emitting a count
      // change, so the zero has to be published here or the menu keeps the last
      // count and its step arrows.
      this.clearSearch();
      return;
    }
    // 0.16 takes the decorations as a nested option; spread at the top level
    // the addon ignores them and never reports a result count.
    const opts = { decorations: getSearchDecorations(), incremental: true };
    if (direction < 0) this.searchAddon.findPrevious(query, opts);
    else this.searchAddon.findNext(query, opts);
  }

  /** Drop the highlights and reset the count (menu closed or query emptied). */
  clearSearch(): void {
    this.searchAddon?.clearDecorations();
    for (const cb of this.searchSubscribers) cb(0);
  }

  /** Subscribe to match-count changes; returns the unsubscribe. */
  onSearchResults(cb: (count: number) => void): () => void {
    this.searchSubscribers.add(cb);
    return () => {
      this.searchSubscribers.delete(cb);
    };
  }

  mount(container: HTMLElement) {
    container.innerHTML = `
      <div class="terminal-view">
        <div class="tv-main">
          <div class="tv-terminal-wrap">
            <div class="tv-terminal" role="region" aria-label="SSH terminal output"></div>
            <div class="tv-overlay hidden" role="dialog" aria-modal="true" aria-labelledby="tv-overlay-title">
              <div class="tv-overlay-content">
                <div class="tv-overlay-title" id="tv-overlay-title">Connecting...</div>
                <div class="tv-overlay-progress">
                  <div class="tv-progress-bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="Connection progress"><div class="tv-progress-fill"></div></div>
                </div>
                <div class="tv-overlay-stage" aria-live="polite"></div>
                <div class="tv-overlay-error hidden" role="alert"></div>
                <div class="tv-overlay-output hidden"><pre class="tv-output-text"></pre></div>
                <div class="tv-overlay-actions">
                  <button class="btn-text tv-overlay-cancel">Cancel</button>
                </div>
              </div>
            </div>
            <div class="tv-banner hidden" role="alert">
              <span class="tv-banner-msg">Connection lost</span>
              <div class="tv-banner-actions">
                <button class="btn-primary btn-small tv-banner-reconnect">Reconnect</button>
                <button class="btn-text tv-banner-giveup hidden">Give up</button>
                <button class="btn-text tv-banner-back">Back to hosts</button>
              </div>
            </div>
          </div>
          <div
            class="tv-resizer hidden"
            id="tv-sidebar-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-controls="tv-sidebar"
            aria-label="Resize side panel"
            tabindex="0"
            title="Drag to resize side panel"
          ></div>
          <div class="tv-sidebar hidden" id="tv-sidebar">
            <div class="sb-toggle" role="tablist" aria-label="Panel content">
              <button class="sb-toggle-btn sb-toggle-kb active" role="tab" aria-selected="true" aria-label="Knowledge Base" title="Knowledge Base">${icons.book}</button>
              <button class="sb-toggle-btn sb-toggle-replay" role="tab" aria-selected="false" aria-label="Command Replay" title="Command Replay">${icons.clock}</button>
              <button class="sb-toggle-btn sb-toggle-events" role="tab" aria-selected="false" aria-label="Events" title="Events" hidden>${icons.events}</button>
              <button class="sb-toggle-btn sb-toggle-netbox" role="tab" aria-selected="false" aria-label="NetBox device details" title="NetBox device details" hidden>${icons.netbox}</button>
              <button class="sb-toggle-btn sb-toggle-files" role="tab" aria-selected="false" aria-label="Files" title="Files">${icons.folder}</button>
              <button
                class="sb-undock-btn"
                id="panel-undock"
                title="Undock side panel into its own window"
                aria-label="Undock side panel"
              >${icons.undock}<span>Undock</span></button>
            </div>
            <div class="sb-content">
              <p class="sb-placeholder">Select a suggestion to see command details</p>
            </div>
          </div>
        </div>
        <div class="tv-live-status visually-hidden" role="status" aria-label="Connection status"></div>
      </div>
    `;
    this.root = container.firstElementChild as HTMLElement;

    this.initTerminal();

    // Right-click context menu on the terminal area
    this.$(".tv-terminal-wrap")!.addEventListener("contextmenu", (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest?.(".ctx-search")) return; // native menu in search input
      e.preventDefault();
      this.showContextMenu(e.clientX, e.clientY);
    });

    // Event applies theme to THIS terminal — keeps every session tab in sync
    this.themeChangeHandler = () => this.applyTerminalTheme(getTerminalTheme());
    window.addEventListener("comnd:terminal-theme", this.themeChangeHandler);

    // Events apply to THIS terminal — keeps every session tab in sync
    this.timestampsChangeHandler = () => this.syncTimestamps();
    this.timestampsFormatHandler = () => this.syncTimestamps();
    window.addEventListener("comnd:timestamps", this.timestampsChangeHandler);
    window.addEventListener("comnd:timestamps-format", this.timestampsFormatHandler);

    this.suggestionsChangeHandler = () => this.syncSuggestions();
    window.addEventListener("comnd:suggestions", this.suggestionsChangeHandler);

    this.ghostTextChangeHandler = () => this.syncGhostText();
    window.addEventListener("comnd:ghost-text", this.ghostTextChangeHandler);

    this.autoCopyChangeHandler = () => this.syncAutoCopy();
    window.addEventListener("comnd:auto-copy", this.autoCopyChangeHandler);
    this.syncAutoCopy();

    this.highlightChangeHandler = (e: Event) => {
      this.syncHighlight();
      this.retroScheduler?.onToggle((e as CustomEvent<boolean>).detail === true);
    };
    window.addEventListener("comnd:output-highlight", this.highlightChangeHandler);
    this.syncHighlight();

    // Undock from the docked home; Mod+Shift+B reaches the same place by key.
    this.$("#panel-undock")?.addEventListener("click", () => {
      void setPanelUndocked(true);
    });
    // Set the advertised combination through the DOM, never by interpolating it
    // into the markup: a saved binding can contain a quote and would truncate
    // the attribute. A rebinding changes the combo this control advertises.
    this.shortcutsChangeHandler = () => {
      this.$("#panel-undock")?.setAttribute(
        "aria-keyshortcuts",
        ariaKeyShortcuts("toggle-side-panel"),
      );
    };
    window.addEventListener("comnd:shortcuts", this.shortcutsChangeHandler);
    this.shortcutsChangeHandler();
    this.initSidebarResize();
    this.initSidebarToggle();
    // The panel is app-wide (ADR-013) and lives in lib/side-panel.ts; this view
    // paints its state into the docked home and, while it is the active tab,
    // keeps the subject in step with the prompt.
    this.panelHandlers = {
      filesNavigate: (sessionId, path) => void this.navigateFiles(sessionId, path),
      filesToggleDirectory: (sessionId, path) => void this.toggleFilesDirectory(sessionId, path),
      filesRefresh: (sessionId) => void this.refreshFilesPanel(sessionId),
      filesUpload: (sessionId, path, folder) => void this.uploadFile(sessionId, path, folder),
      filesDownload: (sessionId, path, name, folder) => void this.downloadFile(sessionId, path, name, folder),
      filesCancel: (sessionId, transferId) => void this.cancelFileTransfer(sessionId, transferId),
      eventFilter: (owner, query, ruleId, checked, queryId) =>
        this.events?.filter(owner, query, ruleId, checked, queryId),
      eventNavigate: (owner, target) => this.events?.navigate(owner, target),
      eventAddTemporary: (owner, text) => this.events?.addTemporary(owner, text),
      eventRemoveTemporary: (owner, id) => this.events?.removeTemporary(owner, id),
      play: (command) => this.playReplay(command),
      add: () => this.openReplaySaveDialog(),
      runExample: (command) => this.runExampleCommand(command),
      retryNetbox: () => retrySidePanelNetbox(),
      refreshNetbox: () => refreshSidePanelNetbox(),
      connect: (hostId) => this.onConnectHostCb(hostId),
      // The main window owns tabs and external navigation; routing these as
      // actions keeps the docked and undocked homes on one path.
      switchSession: (sessionId) => applySidePanelAction({ type: "switch", sessionId }),
      openLink: (url) => applySidePanelAction({ type: "open-url", url }),
    };
    this.panelUnsubscribe = subscribeSidePanel((state) => this.applyPanelState(state));
    this.applyPanelState(getSidePanelState());

    // Scrollback search lives in the controls menu: the shortcut above opens it
    // with the caret in the field, so this view keeps only the addon API.
    // Overlay cancel
    this.$(".tv-overlay-cancel")!.addEventListener("click", () => {
      void this.cancelConnect();
    });

    // Disconnect banner actions
    this.$(".tv-banner-reconnect")!.addEventListener("click", () => {
      void this.reconnect();
    });
    this.$(".tv-banner-giveup")!.addEventListener("click", () => {
      this.stopAutoReconnect();
    });
    this.$(".tv-banner-back")!.addEventListener("click", () => {
      this.reconnectLoop.cancel();
      this.onRequestCloseCb();
    });

    // Window resize, the nav splitter, the terminal sidebar and font changes
    // all reach fit() through the ResizeObserver installed in initTerminal.

    // Prevent Ctrl+W from closing browser tab — must pass through to remote
    this.ctrlWHandler = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key === "w" && this.channel.state === "connected") {
        e.preventDefault();
      }
    };
    window.addEventListener("keydown", this.ctrlWHandler);
  }

  async connect(host: Host, sessionId?: number) {
    // If this view is already connected to this host, just reattach — no
    // reconnect needed. Duplicate sessions get their own view, so this only
    // fires when the same view is asked to connect again.
    if (this.channel.state === "connected" && this.host && isSameConnectAccount(this.host, host)) {
      log.info(LogTag.Terminal, `Reattaching to existing session for '${host.display_name}'`);
      this.hideOverlay();
      this.hideDisconnectBanner();
      this.updateStatusBar("connected");
      this.notifyConnectedOnce();
      this.terminal?.focus();
      return;
    }

    this.host = host;
    this.filesRegisteredSessionId = null;
    // A connect (or Reconnect) is a new SSH session: nothing the previous one
    // fetched may be reused, including a summary fetched while this view was
    // disconnected. Publishing below then republishes the subject and fetches
    // when the panel is open on NetBox.
    releaseSidePanelNetboxSession(this);
    // The app-wide panel follows the active tab (ADR-013); publish this host so
    // the NetBox tab appears only for a NetBox-sourced device.
    this.publishNetboxHost();
    log.info(LogTag.Terminal, `Connect flow starting for '${host.display_name}' (${host.hostname}:${host.port})`);
    this.connectCancelled = false;
    this.authInteractive = false;
    // Global setting, read once per connect so the cached value is current
    // before this session can drop. The read runs alongside the KB load below.
    const autoReconnectSetting = getAppConfig()
      .then((config) => { this.autoReconnectEnabled = config.auto_reconnect; })
      .catch(() => undefined);
    // Seed event visibility only after saved settings have loaded, so a saved
    // hidden rule never starts from built-in defaults in a fresh session.
    const eventsReady = loadTerminalEvents().catch(() => undefined);
    // A new session is a new stall surface: a previous session's stall must
    // not suppress this session's first report (issue #190).
    this.stalledSessionId = null;
    // New session: drop any bytes held from a split codepoint, plus any escape
    // sequence the dropped session left half-delivered. The tracker reset must
    // happen here and not only in loadPatterns(), because a failed platform-
    // index load skips that call and would leave the stripper swallowing output.
    this.outputDecoder.reset();
    this.tracker.resetStream();
    // A reconnect can leave the buffer on the alternate screen; seed the flag
    // once because onBufferChange only reports later transitions.
    this.tracker.setFullScreenActive(this.terminal?.buffer.active.type === "alternate");

    // Clear stale output from previous connection attempt
    this.clearOutputBuffer();

    // Show connecting overlay
    this.updateStatusBar("connecting");
    this.setProgress("Initializing...", 5);

    try {
      // Load platform index for prompt patterns + KB
      this.setProgress("Loading knowledge base...", 8);
      try {
        this.platformIndex = await loadPlatformIndex(host.platform);
        this.tracker.loadPatterns(
          this.platformIndex.prompt_patterns,
          this.platformIndex.default_mode,
          this.platformIndex.secret_prompt_patterns ?? [],
        );
        this.currentMode = this.tracker.mode;
        this.controller.setPlatformIndex(this.platformIndex);
        this.controller.setMode(this.currentMode);
        log.info(LogTag.Terminal, `Platform index loaded: ${this.platformIndex.name}, initial mode: ${this.currentMode || "unknown"}`);
      } catch (e) {
        log.warn(LogTag.Terminal, `Failed to load platform index: ${e}`);
      }

      // Settle the setting and event-config reads before the session can drop.
      await Promise.all([autoReconnectSetting, eventsReady]);

      // The awaits above are a teardown window: cleanup() nils `this.host` and
      // disposes the channel, and a cancel marks the connect abandoned. Opening
      // a session now would register it in the backend with no view listening.
      if (this.connectCancelled || this.host !== host) return;
      this.events?.configure(host.platform);

      // Determine terminal dimensions
      const cols = this.terminal?.cols ?? 80;
      const rows = this.terminal?.rows ?? 24;

      // Initiate SSH connection. Secret-ref hosts resolve credentials in the
      // backend during this await — show that stage (chunk 10).
      if (host.credential?.type === "secret_ref") {
        const name = PROVIDER_NAMES[host.credential.provider] ?? host.credential.provider;
        this.setProgress(`Resolving credentials via ${name}...`, 25);
      } else {
        this.setProgress(`Connecting to ${host.hostname}:${host.port}...`, 25);
      }

      // Register listeners and open the SSH connection. The tab pre-mints
      // the id so it can key the session before the connection exists.
      await this.channel.connect(
        host.id,
        { cols, rows, linkTarget: host.link_target ?? null },
        sessionId,
      );

      if (!this.connectCancelled && this.host === host) {
        this.filesRegisteredSessionId = this.channel.sessionId;
        this.refreshRegisteredFilesPanel();
      }

      // Reconcile PTY dimensions: a font-driven remeasure (fonts.ready gate)
      // can resize the terminal after cols/rows were captured above but before
      // the SSH connection completes. onResize discards updates while state is
      // "connecting", so send the latest dimensions explicitly once the session
      // is registered (it is — insert_session runs before the IPC resolves).
      const curCols = this.terminal?.cols ?? 0;
      const curRows = this.terminal?.rows ?? 0;
      if (curCols !== cols || curRows !== rows) {
        log.info(LogTag.Terminal, `Post-connect resize: ${cols}x${rows} → ${curCols}x${curRows}`);
        sshResize(this.channel.sessionId!, curCols, curRows).catch(() => {});
      }

      log.info(LogTag.Terminal, `sshConnect resolved successfully (session_id=${this.channel.sessionId})`);
    } catch (err) {
      // User cancelled (overlay Cancel / Ctrl+C at the auth prompt): the
      // view is already torn down — a late backend rejection must not
      // flash an error overlay on the abandoned connect (issue #12).
      if (this.connectCancelled) return;
      log.error(LogTag.Terminal, `Connection failed: ${err}`);
      // An automatic attempt's rejection is the loop's to handle; the banner
      // owns the UI, and the loop either schedules the next attempt or stops.
      if (this.reconnectLoop.ownsFailure) {
        this.hideOverlay();
        this.reconnectLoop.onAttemptFailed();
        return;
      }
      this.showError(String(err));
    }
  }

  private handleSessionEvent(e: SessionEvent) {
    switch (e.type) {
      case "output": {
        // `decoded.bytes` holds complete characters only — a codepoint split
        // between events is withheld and delivered with the next chunk, so the
        // raw byte path never writes half a character (issue #135).
        const decoded = this.outputDecoder.decode(e.data);
        const text = decoded.text;

        if (e.phase === "connected") {
          if (this.reconnectSeparatorPending) {
            this.reconnectSeparatorPending = false;
            this.writeReconnectSeparator();
          }
          const buf = this.terminal!.buffer.active;
          const lineBefore = buf.baseY + buf.cursorY;

          // Output highlighting — the paint pass reads whole lines back from
          // the buffer, so a chunk without a newline is echo or a half-written
          // line: matching it would colour the command the user is typing
          // (`receivingOutput` stays true for a moment after real output, so it
          // cannot separate the two). A chunk that carries output has a
          // newline, which also covers the first output chunk.
          const highlightOn = getOutputHighlightEnabled()
            && text.includes("\n")
            && !this.tracker.isPassthrough
            && this.outputHighlighter !== null;
          // Paint after the write parses instead of baking ANSI into the
          // bytes, so turning the feature off can dispose the colour. The
          // start row is a marker re-registered after every parsed write, so a
          // queued chunk starts where the previous one ended.
          const paint = highlightOn && this.outputHighlighter!.shouldDecorate(text);

          this.terminal?.write(decoded.bytes, () => {
            const b = this.terminal?.buffer.active;
            if (!b) return;
            const end = b.baseY + b.cursorY;
            const marker = this.writeStartMarker;
            const startRow = marker && !marker.isDisposed ? marker.line : null;
            this.anchorWriteStart();
            this.timestampGutter?.onWrite(lineBefore, end);
            // A chunk already in flight when the toggle turned off must not
            // repaint the cells it was going to decorate.
            if (!getOutputHighlightEnabled()) return;
            const first = forwardPaintStart({
              startRow,
              lineBefore,
              endRow: end,
              text,
              startRowText: startRow !== null && startRow >= 0
                ? b.getLine(startRow)?.translateToString(true) ?? null
                : null,
              cols: this.terminal?.cols ?? 80,
            });
            if (first < 0 || first >= b.length) return;
            if (paint) {
              this.retroHighlighter?.decorateRows(this.highlightRules, first, end);
            } else {
              // Nothing is painted here (burst, passthrough, no rules), but a
              // device recolour still has to clear any highlight it replaced.
              this.retroHighlighter?.releaseDeviceColored(first, end);
            }
          });
          // Cursor-escape desync guard: remote showed the cursor while ghost
          // had hidden it — sync bookkeeping so a later hide() doesn't strand
          // the cursor invisible.
          if (text.includes("\x1b[?25h") && this.ghostText?.isShowing()) {
            this.ghostText.notifyCursorShown();
          }

          // Feeds the line tracker (original untransformed text — injected ANSI
          // would corrupt prompt matching), then echo re-sync + burst timer.
          this.controller.onOutput(text);
        } else if (this.authInteractive) {
          // Interactive auth phase (issue #12): the device's output — the
          // `Password: ` prompt, banners, instructions — goes straight into
          // the real terminal. Observe-only: nothing here reaches the line
          // tracker or shadow buffer, so an auth prompt cannot corrupt
          // mode detection; the first connected-phase output initializes
          // the tracker cleanly.
          this.terminal?.write(decoded.bytes);
        } else {
          // Connection phase — capture output for the output pane
          const cleanText = stripAnsi(text);
          this.outputBuffer.push(cleanText);
          this.renderOutputPane();
        }

        break;
      }

      case "connected": {
        log.info(LogTag.Terminal, `SSH connected event received (session_id=${this.channel.sessionId})`);
        this.authInteractive = false;
        // An automatic attempt succeeded: hide the banner and arm the
        // stability check that refills the attempt budget.
        this.reconnectLoop.onConnected();
        this.hideDisconnectBanner();
        // Update last_connected timestamp
        if (this.host) {
          touchHost(this.host.id).catch(() => {});
        }
        this.hideOverlay();
        // A menu or dialog can be open while the connection completes; it owns
        // keyboard focus, so this event must not pull focus into xterm.
        if (!this.focusOwnedByOverlay()) this.terminal?.focus();
        this.updateStatusBar("connected");
        this.updateModeDisplay(this.currentMode);
        this.controller.setConnected(true);

        // Initialize ghost text overlay, dropdown, and sidebar content
        const termContainer = this.$(".tv-terminal")!;
        if (this.terminal) {
          this.ghostText?.destroy();
          this.dropdown?.destroy();
          this.ghostText = new GhostText(this.terminal, termContainer);
          this.dropdown = new Dropdown(termContainer, (cmd, payload) => {
            this.controller.acceptFromDropdown(cmd, payload);
            // A real click blurs xterm's hidden textarea; put focus back so the
            // next keystroke reaches the terminal (Tab and Enter never leave it).
            this.terminal?.focus();
          }, {
            anchor: () => this.dropdownAnchor(),
            // The panel follows the highlighted row, exactly as ghost text does.
            onSelectionChange: (cmd) => this.controller.onDropdownSelectionChange(cmd),
          });
          // Output highlighter — per-host profile ("auto" → use platform)
          const hlProfile = this.host?.highlight_profile;
          const hlPlatform = hlProfile && hlProfile !== "auto"
            ? hlProfile
            : this.host?.platform ?? "linux-bash";
          if (hlPlatform === "none") {
            this.outputHighlighter = null;
            this.highlightRules = [];
          } else {
            this.outputHighlighter = new OutputHighlighter(hlPlatform);
            this.highlightRules = rulesForPlatform(hlPlatform);
          }
          // Update toolbar button state (disabled when profile is "none")
          this.syncHighlight();
        }

        // Load KB commands into the frontend suggestion engine
        if (this.host) {
          void this.loadKbCommands(
            this.host.platform,
            this.host.os_version ?? null,
            this.platformIndex?.negation_prefix ?? null,
          );
        }
        this.refreshRegisteredFilesPanel();
        this.notifyConnectedOnce();
        break;
      }

      case "disconnected": {
        this.filesLoadSeq++;
        this.filesPendingUploadRefresh.clear();
        this.filesRegisteredSessionId = null;
        this.filesPath = null;
        this.filesTreeSessionId = null;
        this.filesTreeGeneration++;
        this.filesTree = null;
        this.filesConflictChoice = null;
        this.filesFolderConflictChoice = null;
        if (this.filesFolder) {
          this.filesFolder.cancelled = true;
          this.filesFolder.abort.abort();
        }
        this.filesTransfer = null;
        if (this.panelActive && getSidePanelState().mode === "files") {
          setSidePanelError("Connect to a host to browse files.");
        }
        // The session ended, so a paste awaiting confirmation has no sink.
        this.closePasteDialog();
        this.clearOutputBuffer();
        this.controller.setConnected(false);
        log.info(LogTag.Terminal, `SSH disconnected event: ${e.reason}`);
        const wasConnected = e.wasConnected;

        // "connection_lost" = TCP dropped / keepalive failed (network blip,
        // VPN flap, server reboot). Show the reconnect banner so the user can
        // get back in without navigating to the host list.
        //
        // "channel_closed" / "channel_eof" = the remote end closed the channel
        // (user typed `exit`, server shutdown, admin reset). Treat as a clean
        // session end — bounce to host list or clean up the green dot.
        const reason = e.reason;
        const isConnectionLost = reason === "connection_lost";

        // The SSH transport behind this view ended, so the NetBox summaries it
        // fetched go with it: the view stays for Reconnect, but a republish
        // fetches rather than reusing the dropped connection's data.
        if (wasConnected && this.host) releaseSidePanelNetboxSession(this);

        if (wasConnected && this.host && isConnectionLost) {
          // Unexpected network drop — show reconnect banner in the terminal
          this.showDisconnectBanner(reason);
          this.updateStatusBar("disconnected");
          // The tab stays so the banner's Reconnect is reachable: this is a
          // lost connection, not a session the app should tear down. The
          // panel's NetBox entries for this view were released above, so the
          // republish on Reconnect fetches rather than reusing them.
          this.onConnectionLostCb();
          // Only a lost connection retries. channel_closed / channel_eof and
          // user disconnects keep today's clean-end behaviour (issue #329).
          if (this.autoReconnectEnabled) this.reconnectLoop.start();
        } else if (wasConnected && this.host) {
          // Clean session end (exit / channel closed / EOF)
          const wrapper = this.terminal?.element?.closest(".app-view") as HTMLElement | null;
          const terminalVisible = wrapper && wrapper.style.display !== "none";

          if (terminalVisible) {
            // User was looking at the terminal — close it and return to host list
            this.onDisconnectCb();
          } else {
            // User was in host list — silently clean up green dot
            this.onSessionDiedCb();
          }
        }
        break;
      }

      case "connect-failed": {
        log.error(LogTag.Terminal, `SSH connect failed: ${e.reason}`);
        this.closePasteDialog();
        // A failure of an automatic attempt belongs to the reconnect banner;
        // showing the connect overlay would strand a Retry button over a loop
        // that is already scheduling the next attempt.
        if (this.reconnectLoop.ownsFailure) {
          this.hideOverlay();
          this.reconnectLoop.onAttemptFailed();
        } else {
          this.showError(`Connection dropped during setup (${e.reason})`);
        }
        break;
      }

      case "error": {
        log.error(LogTag.Terminal, `SSH error event: ${e.reason}`);
        if (this.reconnectLoop.ownsFailure) {
          this.hideOverlay();
          this.reconnectLoop.onAttemptFailed();
          break;
        }
        this.showError(e.reason);
        break;
      }

      case "tofu": {
        log.info(LogTag.Terminal, e.reason);
        break;
      }

      case "tofu-pending": {
        // Needs a human; an automatic attempt must not keep retrying behind
        // the confirmation dialog.
        this.reconnectLoop.onAuthRequired();
        // First-seen host key — OpenSSH-style verification before the
        // handshake proceeds. Cancel/Esc/backdrop = reject (safe default).
        const sid = this.channel.sessionId;
        if (sid == null) break;
        const stageEl = this.$(".tv-overlay-stage");
        if (stageEl) stageEl.textContent = "Verifying host key…";
        this.tofuDialogClose = confirmDialog({
          title: "Unknown host key",
          message: `The server <code>${escHtml(e.hostKey)}</code> is not known yet.<br/>` +
            `Key type: <code>${escHtml(e.keyType)}</code><br/>` +
            `Fingerprint: <code>${escHtml(e.fingerprint)}</code><br/><br/>` +
            `Compare this against the fingerprint you expect (e.g. from <code>ssh-keyscan</code> ` +
            `or the device admin). Accept only if it matches.`,
          confirmLabel: "Accept and save",
          onConfirm: () => { void tofuRespond(sid, true); },
          onCancel: () => { void tofuRespond(sid, false); },
        });
        break;
      }

      case "auth-url": {
        // The user must open the login page; stop automatic retries and let
        // the existing overlay flow own the attempt.
        this.reconnectLoop.onAuthRequired();
        const url = e.url;
        log.info(LogTag.Terminal, `Auth URL surfaced (user opens): ${url}`);
        // Always raise the overlay: an automatic attempt keeps it down while
        // it retries, so leaving it to the connect flow would put the "Open
        // login page" button on a hidden panel — and a browser-auth round on
        // an interactive connect (Tailscale host saved as password-auth) wants
        // this overlay too, exactly as web-auth hosts behave.
        this.authInteractive = false;
        this.setProgress("Waiting for browser authentication…", 25);
        // Update overlay stage text
        const stageEl = this.$(".tv-overlay-stage");
        if (stageEl) {
          stageEl.textContent = "Authentication required — open the login URL to continue";
        }
        // Add an "Open login page" button next to Cancel. The URL comes from
        // the server, so the browser must launch only on an explicit click
        // (never auto-open). One button only — the banner and the kbd-int
        // loop can both report a URL for the same session.
        const actionsEl = this.$(".tv-overlay-actions");
        if (actionsEl && !actionsEl.querySelector(".tv-open-auth")) {
          const openBtn = document.createElement("button");
          openBtn.className = "btn-primary tv-open-auth";
          openBtn.textContent = "Open login page";
          openBtn.addEventListener("click", () => openUrl(url));
          actionsEl.insertBefore(openBtn, actionsEl.firstChild);
        }
        break;
      }

      case "auth-interactive": {
        // Password-auth host with no stored password (issue #12): show the
        // real terminal so the device's prompt is visible and typed input
        // answers it. The connect overlay's read-only pane is bypassed.
        // Automatic retries stop here: the prompt is the user's to answer.
        this.reconnectLoop.onAuthRequired();
        log.info(LogTag.Terminal, "Interactive auth mode armed — showing terminal");
        this.authInteractive = true;
        // Fresh connect attempt: the collector stays inactive until the
        // first round arrives, so an early Enter cannot queue a phantom
        // empty answer for a round that has not been asked yet.
        this.authInput.reset();
        this.hideOverlay();
        this.terminal?.focus();
        break;
      }

      case "auth-round": {
        // One credential round to answer: prime the collector with these
        // prompts (a wrong password re-prompt arrives as a fresh round).
        this.reconnectLoop.onAuthRequired();
        log.info(LogTag.Terminal, `Interactive auth round (${e.prompts.length} prompt(s))`);
        this.authInteractive = true;
        // A URL banner earlier routed this round's prompt text to the
        // overlay buffer (the backend writes it before emitting this
        // event) — replay it into the terminal so the question the user
        // must answer is actually visible.
        this.flushOutputBufferToTerminal();
        this.authInput.setRound(e.prompts);
        this.hideOverlay();
        this.terminal?.focus();
        break;
      }
    }
  }

  // ─── Overlay / Banner UI ─────────────────────────────────────────

  private setProgress(stage: string, percent: number) {
    this.progress.stage = stage;
    // An automatic attempt reports in the banner. The connect overlay sits
    // above it (z-index 50 vs 40) and would hide the Give up and Reconnect
    // controls for the whole attempt, so it stays down unless the attempt
    // hands over to the user (auth hand-over ends the loop first).
    if (this.reconnectLoop.looping) return;
    const overlay = this.$(".tv-overlay");
    const stageEl = this.$(".tv-overlay-stage");
    const fillEl = this.$(".tv-progress-fill");
    const errorEl = this.$(".tv-overlay-error");
    const actionsEl = this.$(".tv-overlay-actions");
    const titleEl = this.$(".tv-overlay-title");

    overlay?.classList.remove("hidden");
    if (stageEl) stageEl.textContent = stage;
    if (fillEl) fillEl.style.width = `${percent}%`;
    this.$(".tv-progress-bar")?.setAttribute("aria-valuenow", String(percent));
    if (titleEl) titleEl.textContent = `Connecting to ${this.host?.display_name ?? "host"}`;
    errorEl?.classList.add("hidden");
    // Replaces action buttons; does NOT affect sibling elements like .tv-overlay-output
    if (actionsEl) {
      actionsEl.innerHTML = `<button class="btn-text tv-overlay-cancel">Cancel</button>`;
      this.$(".tv-overlay-cancel")?.addEventListener("click", () => this.cancelConnect());
    }
  }

  private showError(message: string) {
    this.authInteractive = false;
    const overlay = this.$(".tv-overlay");
    const stageEl = this.$(".tv-overlay-stage");
    const fillEl = this.$(".tv-progress-fill");
    const errorEl = this.$(".tv-overlay-error");
    const actionsEl = this.$(".tv-overlay-actions");
    const titleEl = this.$(".tv-overlay-title");

    overlay?.classList.remove("hidden");
    if (titleEl) titleEl.textContent = "Connection Failed";
    if (stageEl) stageEl.textContent = "";
    if (fillEl) fillEl.style.width = "0%";
    if (errorEl) {
      errorEl.textContent = message;
      errorEl.classList.remove("hidden");
    }
    // Show output pane if buffer has content (preserve for debugging),
    // hide it otherwise so stale data doesn't persist on next connect.
    const outputPane = this.$(".tv-overlay-output");
    if (outputPane) {
      if (this.outputBuffer.length > 0) {
        outputPane.classList.remove("hidden");
      } else {
        outputPane.classList.add("hidden");
      }
    }
    if (actionsEl) {
      actionsEl.innerHTML = `
        <button class="btn-primary btn-small tv-overlay-retry">Retry</button>
        <button class="btn-text tv-overlay-back">Back to hosts</button>
      `;
      this.$(".tv-overlay-retry")?.addEventListener("click", () => this.reconnect());
      this.$(".tv-overlay-back")?.addEventListener("click", () => this.disconnect());
    }
    this.updateStatusBar("error");
  }

  private hideOverlay() {
    this.$(".tv-overlay")?.classList.add("hidden");
  }

  private showDisconnectBanner(reason: string) {
    const banner = this.$(".tv-banner");
    const msgEl = this.$(".tv-banner-msg");
    banner?.classList.remove("hidden");
    if (msgEl) {
      const reasonText = reason === "connection_lost"
        ? "Connection lost — network dropped or host unreachable"
        : reason === "channel_closed" ? "Session ended"
        : reason === "channel_eof" ? "Remote closed connection"
        : "Connection lost";
      msgEl.textContent = reasonText;
    }
    this.updateStatusBar("disconnected");
  }

  private hideDisconnectBanner() {
    this.$(".tv-banner")?.classList.add("hidden");
  }

  /**
   * Paint the reconnect loop into the banner (issue #329). The loop owns this
   * copy; `showDisconnectBanner` sets the plain lost-connection text before the
   * loop starts, and this replaces it while the loop is running.
   */
  private renderReconnectState(state: AutoReconnectStatus): void {
    const banner = this.$(".tv-banner");
    if (!banner) return;
    const msgEl = this.$(".tv-banner-msg");
    const giveUp = this.$(".tv-banner-giveup");
    const setMsg = (text: string) => {
      if (msgEl) msgEl.textContent = text;
    };

    if (state.kind === "idle") {
      // Cancelled by the user: the banner stays with the plain copy and the
      // manual Reconnect, but nothing is scheduled.
      giveUp?.classList.add("hidden");
      return;
    }

    if (state.kind === "settling") {
      // Connected again, just not stable yet. The session is usable, so the
      // banner goes away; a drop inside 15s brings it back through `start()`.
      banner.classList.add("hidden");
      giveUp?.classList.add("hidden");
      return;
    }

    banner.classList.remove("hidden");
    giveUp?.classList.toggle("hidden", state.kind === "stopped");

    if (state.kind === "waiting") {
      const seconds = Math.round(state.delayMs / 1_000);
      setMsg(`Connection lost — reconnecting to the host in ${seconds}s (attempt ${state.attempt}/${AUTO_RECONNECT_MAX_ATTEMPTS})`);
      // Nothing is connecting during a backoff wait, so the tab must not keep
      // reporting the "connecting" status the failed attempt left behind.
      this.updateStatusBar("disconnected");
    } else if (state.kind === "connecting") {
      setMsg(`Connection lost — reconnecting to the host (attempt ${state.attempt}/${AUTO_RECONNECT_MAX_ATTEMPTS})…`);
    } else {
      if (state.reason === "exhausted") {
        setMsg(`Could not reconnect to the host after ${AUTO_RECONNECT_MAX_ATTEMPTS} attempts — the network may still be down`);
      } else if (state.reason === "unstable") {
        setMsg("Connection keeps dropping — automatic reconnect to the host stopped. Reconnect when the network is stable.");
      } else if (state.reason === "auth") {
        setMsg("Automatic reconnect to the host stopped — sign in below, or Reconnect");
      } else {
        setMsg("Connection lost — network dropped or host unreachable");
      }
      // Every stop leaves the session disconnected.
      this.updateStatusBar("disconnected");
    }
  }

  /** User stopped the loop (Give up or a keystroke): keep the manual banner. */
  private stopAutoReconnect(): void {
    this.reconnectLoop.cancel();
    this.showDisconnectBanner("connection_lost");
  }

  // ─── Connection status ───────────────────────────────────────────

  /**
   * Connection status, mirrored so callers can tell a live session from a
   * failed attempt that is only holding its tab open for Retry.
   */
  get connectionStatus(): SessionLifecycle {
    return this.status;
  }

  /**
   * Run `callback` once when this session connects successfully. A view that
   * is still connecting waits for its `connected` event, so a failed attempt
   * never fires it; a dead view ignores it. Existing one-shot callbacks are
   * preserved, and a callback already connected runs now.
   */
  whenConnected(callback: () => void): void {
    if (this.status === "connected") {
      this.runConnectedCallback(callback);
      return;
    }
    if (!isLiveSession(this.status)) return;
    const previous = this.onConnectedOnce;
    this.onConnectedOnce = previous
      ? () => {
          this.runConnectedCallback(previous);
          this.runConnectedCallback(callback);
        }
      : callback;
  }

  /**
   * True when an open menu or modal owns keyboard focus. An asynchronous
   * connection event must not move focus into xterm and leave a visible menu
   * unable to receive arrows and Enter.
   */
  private focusOwnedByOverlay(): boolean {
    const active = document.activeElement as HTMLElement | null;
    return !!active?.closest('[role="menu"], [role="dialog"], .modal-panel');
  }

  private updateStatusBar(status: SessionLifecycle) {
    const changed = status !== this.status;
    this.status = status;

    // The visible device status lives on the session tab now. This hidden
    // region keeps role="status" announcements for connection transitions;
    // mode is left out on purpose, because prompt detection would otherwise
    // announce on every command.
    const live = this.$(".tv-live-status");
    if (live) {
      const target = this.host ? ` ${this.host.hostname}` : "";
      switch (status) {
        case "connecting": live.textContent = `Connecting to${target || " host"}`; break;
        case "connected": live.textContent = `Connected to${target || " host"}`; break;
        case "disconnected": live.textContent = `Disconnected from${target || " host"}`; break;
        case "error": live.textContent = `Connection error on${target || " host"}`; break;
      }
    }

    if (changed) this.onStatusChange?.(status);
  }

  // ─── Navigation / lifecycle ──────────────────────────────────────

  /**
   * Full disconnect — terminate SSH session and clean up.
   * Called on Ctrl+Shift+W or programmatic disconnect.
   */
  async disconnect() {
    log.info(LogTag.Terminal, "Full disconnect requested");
    this.connectCancelled = true;
    this.reconnectLoop.cancel();
    await this.channel.disconnect();
    this.cleanup();
    this.onDisconnectCb();
  }

  private async cancelConnect() {
    this.connectCancelled = true;
    this.reconnectLoop.cancel();
    this.clearOutputBuffer();
    await this.channel.disconnect();
    this.cleanup();
    this.onDisconnectCb();
  }

  /**
   * Open a new session to the same host. The one connect path for both the
   * user's Reconnect and the automatic loop (`fromAuto`, issue #329) — an
   * automatic attempt must not cancel the loop it is running in, and keeps the
   * banner so it can report the next delay.
   */
  private async reconnect(fromAuto = false) {
    if (!fromAuto) {
      this.reconnectLoop.cancel();
      this.hideDisconnectBanner();
    }
    this.clearOutputBuffer();
    if (!this.host) {
      if (fromAuto) this.reconnectLoop.cancel();
      return;
    }
    this.hideOverlay();
    // The dropped session's scrollback stays: it explains what happened, and
    // the new session continues below a separator written with its first
    // output. Only per-session observation state is reset, so nothing the old
    // session buffered bleeds into the new one (issue #282).
    this.timestampGutter?.reset();
    this.controller.onPromptDetected();
    this.reconnectSeparatorPending = true;
    // Show "reconnecting" state in the status bar while the new connection
    // is being established. The ssh-connected listener will flip it back
    // to "connected" on success; ssh-error will show the error overlay.
    this.updateStatusBar("connecting");
    await this.connect(this.host);
  }

  /**
   * Draw the boundary between the dropped session's scrollback and the first
   * output of the reconnected one. Dim (SGR 2) instead of a colour, so it
   * follows whatever terminal theme the user has chosen.
   */
  private writeReconnectSeparator(): void {
    if (!this.terminal) return;
    const time = formatTimestamp(new Date(), "24h");
    // The remote usually drops mid-line, leaving the cursor after the prompt.
    // Start on a fresh line, without adding a blank one when the previous
    // output already ended with a newline.
    const lead = this.terminal.buffer.active.cursorX === 0 ? "" : "\r\n";
    this.terminal.write(`${lead}\x1b[2m── reconnected ${time} ──\x1b[22m\r\n`);
  }

  // ─── Side panel layout (ADR-003, plan 066) ────────────────────────

  /**
   * Paint the app-wide panel state into this view's docked home.
   *
   * Closed, or undocked into its own window, the sidebar and its resizer stay
   * hidden so the terminal takes the full width — that is what undocking is
   * for. The terminal's ResizeObserver then turns the extra columns into a PTY
   * resize through fit() → terminal.onResize → ssh_resize, the one path
   * ADR-003 allows.
   */
  private applyPanelState(state: SidePanelState): void {
    const docked = state.open && !state.undocked;
    const sidebar = this.$(".tv-sidebar");
    const content = this.$(".sb-content");

    sidebar?.classList.toggle("hidden", !docked);
    this.$(".tv-resizer")?.classList.toggle("hidden", !docked);
    if (sidebar) sidebar.style.width = docked ? `${this.clampDockedWidth(state.dockedWidth)}px` : "";

    for (const mode of ["kb", "replay", "netbox", "events", "files"] as const) {
      const btn = this.$(`.sb-toggle-${mode}`);
      btn?.classList.toggle("active", state.mode === mode);
      btn?.setAttribute("aria-selected", String(state.mode === mode));
    }
    const netboxTab = this.$<HTMLButtonElement>(".sb-toggle-netbox");
    if (netboxTab) {
      netboxTab.hidden = state.netboxHostId === null && state.mode !== "netbox";
    }
    const eventsTab = this.$<HTMLButtonElement>(".sb-toggle-events");
    if (eventsTab) eventsTab.hidden = !getTerminalEvents().enabled && state.mode !== "events";

    if (!docked) {
      this.renderedPanelSnapshot = null;
    } else if (this.panelActive && content && this.panelHandlers &&
               state.snapshot !== this.renderedPanelSnapshot) {
      this.renderedPanelSnapshot = state.snapshot;
      renderSidePanel(content, state.snapshot, this.panelHandlers);
    }

    // A new subject (open, tab switch, mode change) settles the pane; the
    // keystroke path never does — see settleSidebarContent.
    const settleKey = `${docked}|${state.mode}|${this.panelActive}`;
    if (docked && settleKey !== this.panelSettleKey) this.settleSidebarContent();
    this.panelSettleKey = settleKey;

    // A closed → open transition is a new subject. Replay was skipped while the
    // panel was shut (setPanelActive refuses to load into a closed pane), so
    // reopening it after a tab switch would otherwise show the previous host's
    // commands, and Play would have nothing to find.
    const justOpened = state.open && !this.panelWasOpen;
    this.panelWasOpen = state.open;
    if (justOpened && this.panelActive) {
      if (state.mode === "replay") void this.showReplayPanel();
      else if (state.mode === "events") this.refreshEventsPanel();
      else if (state.mode === "files") void this.refreshFilesPanel();
      else this.updateSidebarPlaceholder();
    }
  }

  /**
   * Keep the saved width inside this window's cap without writing the clamped
   * value back: docking again in a wider window restores the saved width.
   */
  private clampDockedWidth(width: number): number {
    const clamped = Math.max(DOCKED_WIDTH_MIN, Math.min(DOCKED_WIDTH_MAX, Math.round(width)));
    const mainWidth = this.$(".tv-main")?.clientWidth ?? 0;
    // A hidden tab reports 0 — clamping against it would collapse the pane.
    if (mainWidth <= 0) return clamped;
    return Math.min(Math.max(DOCKED_WIDTH_MIN, Math.floor(mainWidth * 0.6)), clamped);
  }

  private initSidebarResize() {
    const resizer = this.$(".tv-resizer");
    const sidebar = this.$(".tv-sidebar");
    if (!resizer || !sidebar) return;

    const clampWidth = (width: number) => this.clampDockedWidth(width);

    const applyWidth = (width: number) => {
      const px = clampWidth(width);
      sidebar.style.width = `${px}px`;
      // Persist through the panel state, debounced — a drag is not 40 writes.
      setSidePanelDockedWidth(px);
    };

    resizer.addEventListener("pointerdown", (e: PointerEvent) => {
      if (sidebar.classList.contains("hidden")) return;
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = sidebar.getBoundingClientRect().width;
      resizer.setPointerCapture(e.pointerId);
      resizer.classList.add("active");
      sidebar.classList.add("resizing");
      document.body.classList.add("tv-resizing");
      // The observer still fits every observed frame so the grid follows the
      // drag, while this flag keeps onResize from PTY-resizing the remote on
      // each of them.
      this.sidebarResizing = true;

      const onMove = (ev: PointerEvent) => {
        applyWidth(startWidth - (ev.clientX - startX));
      };

      const stop = (ev: PointerEvent) => {
        if (resizer.hasPointerCapture(ev.pointerId)) resizer.releasePointerCapture(ev.pointerId);
        resizer.classList.remove("active");
        sidebar.classList.remove("resizing");
        document.body.classList.remove("tv-resizing");
        resizer.removeEventListener("pointermove", onMove);
        resizer.removeEventListener("pointerup", stop);
        resizer.removeEventListener("pointercancel", stop);
        this.sidebarResizing = false;
      };

      resizer.addEventListener("pointermove", onMove);
      resizer.addEventListener("pointerup", stop);
      resizer.addEventListener("pointercancel", stop);
    });

    resizer.addEventListener("keydown", (e: KeyboardEvent) => {
      if (sidebar.classList.contains("hidden")) return;
      const step = e.shiftKey ? 48 : 16;
      let delta = 0;
      if (e.key === "ArrowLeft") delta = step;
      else if (e.key === "ArrowRight") delta = -step;
      else if (e.key === "Home") {
        e.preventDefault();
        applyWidth(240);
        return;
      } else if (e.key === "End") {
        e.preventDefault();
        applyWidth(Number.MAX_SAFE_INTEGER);
        return;
      } else {
        return;
      }
      e.preventDefault();
      applyWidth(sidebar.getBoundingClientRect().width + delta);
    });
  }

  // ─── Mode display ────────────────────────────────────────────────

  private updateModeDisplay(mode: string) {
    // Ambient chrome tint follows the platform/mode. The detected mode is
    // also published so the session tab's tooltip and description stay
    // current; that update touches one tab element, never the tab bar.
    this.applyChromeTint();
    this.onModeChange?.(mode);
  }

  /** Re-assert this view's chrome tint (called by App on tab activation). */
  applyChromeTint() {
    const tint = MODE_TINTS[this.currentMode] ?? MODE_TINTS[this.host?.platform ?? ""] ?? "transparent";
    document.documentElement.style.setProperty("--color-chrome-tint", tint);
  }

  // ─── KB loading ──────────────────────────────────────────────────

  private async loadKbCommands(
    platform: string,
    version: string | null,
    negationPrefix?: string | null,
  ) {
    try {
      log.info(LogTag.Kb, `Loading commands for platform=${platform}, version=${version}`);
      const commands = await queryKb(platform);
      log.info(LogTag.Kb, `queryKb returned ${commands.length} commands`);
      this.controller.loadCommands(commands, platform, negationPrefix ?? null, version);
      log.info(LogTag.Terminal, `Loaded ${commands.length} commands for ${platform}`);
    } catch (e) {
      log.warn(LogTag.Terminal, `Failed to load KB commands: ${e}`);
    }
    void refreshValidation(platform);
  }

  // ─── Suggestion pipeline ─────────────────────────────────────────
  // Query/ghost/dropdown logic lives in SuggestionController.

  // ─── Sidebar content ─────────────────────────────────────────────

  /**
   * Settle the panel's content after it changes subject. The class has to leave
   * the element for one style recalc before it comes back, or the animation
   * will not restart on a second tab switch; reading `offsetWidth` forces that
   * recalc. Called only from the panel's deliberate transitions — open, tab
   * switch, replay reload — never from updateSidebarDetail or
   * updateSidebarPlaceholder, which run on the keystroke path where the pane is
   * a live mirror of the prompt and any motion next to the echo reads as lag.
   */
  private settleSidebarContent() {
    const content = this.$(".sb-content");
    if (!content) return;
    content.classList.remove("sb-content--enter");
    void content.offsetWidth;
    content.classList.add("sb-content--enter");
  }

  private updateSidebarDetail(command: Command) {
    if (!this.panelActive) return;
    if (getSidePanelState().mode !== "kb") return; // the replay panel owns the content
    setSidePanelSnapshot({
      kind: "detail",
      command,
      referenceUrl: this.platformIndex?.reference_url ?? null,
    });
  }

  private updateSidebarPlaceholder() {
    if (!this.panelActive) return;
    if (getSidePanelState().mode !== "kb") return;
    setSidePanelSnapshot({ kind: "placeholder", text: "Start typing to see suggestions" });
  }

  // ─── Command Replay panel (docs/specs/09-command-replay.md) ────────────

  private initSidebarToggle() {
    const kbBtn = this.$(".sb-toggle-kb");
    const replayBtn = this.$(".sb-toggle-replay");
    const netboxBtn = this.$(".sb-toggle-netbox");
    kbBtn?.addEventListener("click", () => this.setPanelMode("kb"));
    replayBtn?.addEventListener("click", () => this.setPanelMode("replay"));
    // The NetBox fetch belongs to the shared panel state, so both homes reach
    // the same fresh two-GET load. Selecting the active tab again refetches.
    netboxBtn?.addEventListener("click", () => setSidePanelMode("netbox"));
    this.$(".sb-toggle-events")?.addEventListener("click", () => {
      setSidePanelMode("events");
      this.refreshEventsPanel();
    });
    this.$(".sb-toggle-files")?.addEventListener("click", () => {
      setSidePanelMode("files");
      void this.refreshFilesPanel();
    });
  }

  async refreshFilesPanel(sessionId: number | null = this.channel.sessionId): Promise<void> {
    if (sessionId !== this.channel.sessionId) return;
    await this.navigateFiles(sessionId, this.filesPath);
  }

  private refreshRegisteredFilesPanel(): void {
    const sessionId = this.filesRegisteredSessionId;
    if (sessionId !== null && this.ownsFilesSession(sessionId) &&
        getSidePanelState().open && getSidePanelState().mode === "files") {
      void this.refreshFilesPanel(sessionId);
    }
  }

  private refreshFilesAfterUpload(sessionId: number, remotePath?: string): void {
    if (!this.ownsFilesSession(sessionId)) return;
    if (remotePath !== undefined) this.filesPendingUploadRefresh.add(remotePath);
    if (this.filesNavigationSeq !== null) return;
    const affected = [...this.filesPendingUploadRefresh].some((path) =>
      this.filesPath === remoteParentPath(path) ||
      (this.filesPath !== null && isRemotePathWithin(this.filesPath, path)));
    this.filesPendingUploadRefresh.clear();
    if (affected) {
      void this.refreshFilesPanel(sessionId);
    }
  }

  private publishFilesTransfer(): void {
    const state = getSidePanelState();
    if (!this.panelActive || !state.open || state.mode !== "files" ||
        state.snapshot.kind !== "files" || state.snapshot.sessionId !== this.channel.sessionId) return;
    setSidePanelSnapshot({ ...state.snapshot, transfer: this.filesTransfer ?? undefined });
  }

  private ownsFilesSession(sessionId: number): boolean {
    return this.panelActive && this.channel.state === "connected" && this.channel.sessionId === sessionId;
  }

  async uploadFile(sessionId: number, directory: string, folder = false): Promise<void> {
    if (!this.ownsFilesSession(sessionId) || this.filesPreparing || this.filesTransfer) return;
    const snapshot = getSidePanelState().snapshot;
    if (getSidePanelState().mode !== "files" || snapshot.kind !== "files" ||
        snapshot.sessionId !== sessionId || snapshot.directory.path !== directory) return;
    this.filesPreparing = true;
    try {
      const localPath = await openFileDialog({ multiple: false, directory: folder });
      if (typeof localPath !== "string" || !this.ownsFilesSession(sessionId)) return;
      const name = await basename(localPath);
      if (!name || name === "." || name === ".." || /[/\\\0]/.test(name)) {
        throw new Error("The selected file has an invalid name.");
      }
      if (folder) await this.startFolderTransfer(sessionId, "upload", localPath, remoteChildPath(directory, name), name);
      else await this.startFileTransfer(sessionId, "upload", localPath, remoteChildPath(directory, name), name);
    } catch (error) {
      showToast(`Could not upload ${folder ? "folder" : "file"}: ${String(error)}`, "error", 10000);
    } finally {
      this.filesPreparing = false;
    }
  }

  async downloadFile(sessionId: number, remotePath: string, name: string, folder = false): Promise<void> {
    if (!this.ownsFilesSession(sessionId) || this.filesPreparing || this.filesTransfer) return;
    const snapshot = getSidePanelState().snapshot;
    const parent = remoteParentPath(remotePath);
    const entries = snapshot.kind === "files"
      ? snapshot.tree?.branches[parent]?.entries ??
        (parent === snapshot.directory.path ? snapshot.directory.entries : []) : [];
    if (getSidePanelState().mode !== "files" || snapshot.kind !== "files" ||
        snapshot.sessionId !== sessionId || remotePath !== remoteChildPath(parent, name) ||
        !entries.some((entry) => entry.kind === (folder ? "directory" : "file") && entry.name === name)) return;
    this.filesPreparing = true;
    try {
      if (!validLocalTransferName(name)) {
        throw new Error("The remote file has an invalid name.");
      }
      const directory = await openFileDialog({ directory: true, multiple: false });
      if (typeof directory !== "string" || !this.ownsFilesSession(sessionId)) return;
      const localPath = await join(directory, name);
      if (await basename(localPath) !== name) throw new Error("The remote file has an invalid local name.");
      if (folder) await this.startFolderTransfer(sessionId, "download", localPath, remotePath, name);
      else await this.startFileTransfer(sessionId, "download", localPath, remotePath, name);
    } catch (error) {
      showToast(`Could not download ${folder ? "folder" : "file"}: ${String(error)}`, "error", 10000);
    } finally {
      this.filesPreparing = false;
    }
  }

  private async startFolderTransfer(
    sessionId: number, direction: SftpDirection, localPath: string, remotePath: string, name: string,
  ): Promise<void> {
    const id = crypto.randomUUID();
    const folder = { id, cancelled: false, active: false, cancelSent: false, abort: new AbortController() };
    const skipped: string[] = [];
    let skippedConflicts = 0;
    let processedFolders = 0;
    const connected = () => this.channel.state === "connected" && this.channel.sessionId === sessionId;
    const ensureRunning = () => {
      if (!connected()) throw new Error("The SSH session is no longer connected");
      if (folder.cancelled) throw new Error("Transfer cancelled");
    };
    const unlisten = await listen<{ transfer_id: string; session_id: number; transferred: number; total: number }>(
      "sftp-progress", ({ payload }) => {
        if (payload.transfer_id !== id || payload.session_id !== sessionId || this.filesTransfer?.id !== id) return;
        this.filesTransfer = { ...this.filesTransfer, transferred: payload.transferred, total: payload.total };
        this.publishFilesTransfer();
      },
    );
    try {
      ensureRunning();
      this.filesFolder = folder;
      this.filesTransfer = { id, direction, name, transferred: 0, total: 0, cancellable: true, cancelling: false };
      this.publishFilesTransfer();
      const pending = [{ local: localPath, remote: remotePath }];
      while (pending.length) {
        ensureRunning();
        const current = pending.pop()!;
        const args = { sessionId, direction, localPath: current.local, remotePath: current.remote };
        const destination = await sftpFolderDestination({ ...args, create: false });
        ensureRunning();
        if (destination === "other") throw new Error(`The destination is not a folder: ${direction === "upload" ? current.remote : current.local}`);
        if (destination === "directory") {
          let choice = this.filesFolderConflictChoice;
          if (!choice) {
            const answer = await chooseFileConflict(direction === "upload" ? current.remote : current.local, true, folder.abort.signal);
            ensureRunning();
            if (!answer) throw new Error("Transfer cancelled");
            choice = answer.choice;
            if (answer.remember) this.filesFolderConflictChoice = choice;
          }
          if (choice === "skip") {
            skippedConflicts++;
            continue;
          }
        }
        const entries = direction === "upload"
          ? await sftpLocalList(current.local)
          : (await sftpListFolder(sessionId, current.remote)).entries;
        ensureRunning();
        if (destination === "missing") {
          const created = await sftpFolderDestination({ ...args, create: true });
          if (created !== "missing") throw new Error("The destination folder changed during transfer; nothing was overwritten");
          ensureRunning();
        }
        processedFolders++;
        for (const entry of entries) {
          ensureRunning();
          if (!entry.name || entry.name === "." || entry.name === ".." || /[/\\\0]/.test(entry.name)) {
            throw new Error(`Invalid file name in folder: ${entry.name}`);
          }
          const remote = remoteChildPath(current.remote, entry.name);
          if (entry.kind === "symlink" || entry.kind === "other") {
            skipped.push(direction === "upload" ? await join(current.local, entry.name) : remote);
            continue;
          }
          if (direction === "download" && !validLocalTransferName(entry.name)) {
            throw new Error(`Invalid local file name: ${entry.name}`);
          }
          const local = await join(current.local, entry.name);
          if (entry.kind === "directory") {
            pending.push({ local, remote });
            continue;
          }
          const transfer = { sessionId, direction, localPath: local, remotePath: remote };
          const exists = await sftpDestinationExists(transfer);
          ensureRunning();
          let overwrite = false;
          if (exists) {
            let choice = this.filesConflictChoice;
            if (!choice) {
              const answer = await chooseFileConflict(direction === "upload" ? remote : local, false, folder.abort.signal);
              ensureRunning();
              if (!answer) throw new Error("Transfer cancelled");
              choice = answer.choice;
              if (answer.remember) this.filesConflictChoice = choice;
            }
            if (choice === "skip") {
              skippedConflicts++;
              continue;
            }
            overwrite = true;
          }
          if (this.filesTransfer?.id === id) {
            this.filesTransfer = { ...this.filesTransfer, current: entry.name, transferred: 0, total: entry.size ?? 0 };
            this.publishFilesTransfer();
          }
          folder.active = true;
          folder.cancelSent = false;
          try {
            await sftpTransfer({ ...transfer, transferId: id, overwrite });
          } finally {
            folder.active = false;
          }
        }
      }
      ensureRunning();
      if (!processedFolders) showToast(`Skipped folder ${name}`, "info");
      else showToast(`${direction === "upload" ? "Uploaded" : "Downloaded"} folder ${name}${skippedConflicts ? `; skipped ${skippedConflicts} existing item(s)` : ""}`, "success");
    } catch (error) {
      if (String(error) === "Error: Transfer cancelled" || String(error) === "Transfer cancelled") {
        showToast("Folder transfer cancelled", "info");
      } else {
        throw error;
      }
    } finally {
      unlisten();
      if (skipped.length) showToast(`Skipped symbolic links or unsupported entries: ${skipped.join(", ")}`, "info", 15000);
      if (this.filesFolder === folder) this.filesFolder = null;
      if (this.filesTransfer?.id === id) {
        this.filesTransfer = null;
        this.publishFilesTransfer();
      }
      if (direction === "upload") this.refreshFilesAfterUpload(sessionId, remotePath);
    }
  }

  private async startFileTransfer(
    sessionId: number, direction: SftpDirection, localPath: string, remotePath: string, name: string,
  ): Promise<void> {
    const exists = await sftpDestinationExists({ sessionId, direction, localPath, remotePath });
    if (!this.ownsFilesSession(sessionId)) return;
    let overwrite = false;
    if (exists) {
      let choice = this.filesConflictChoice;
      if (!choice) {
        const answer = await chooseFileConflict(name);
        if (!answer || !this.ownsFilesSession(sessionId)) return;
        choice = answer.choice;
        if (answer.remember) this.filesConflictChoice = choice;
      }
      if (choice === "skip") {
        showToast(`Skipped ${name}`, "info");
        return;
      }
      overwrite = true;
    }
    if (!this.ownsFilesSession(sessionId)) return;
    const id = crypto.randomUUID();
    const unlisten = await listen<{ transfer_id: string; session_id: number; transferred: number; total: number }>(
      "sftp-progress", ({ payload }) => {
        if (payload.transfer_id !== id || payload.session_id !== sessionId || this.filesTransfer?.id !== id) return;
        this.filesTransfer = { ...this.filesTransfer, transferred: payload.transferred, total: payload.total, cancellable: true };
        this.publishFilesTransfer();
      },
    );
    try {
      if (!this.ownsFilesSession(sessionId)) return;
      this.filesTransfer = { id, direction, name, transferred: 0, total: 0, cancellable: false, cancelling: false };
      this.publishFilesTransfer();
      try {
        await sftpTransfer({ transferId: id, sessionId, direction, localPath, remotePath, overwrite });
        showToast(`${direction === "upload" ? "Uploaded" : "Downloaded"} ${name}`, "success");
      } catch (error) {
        if (String(error) !== "Transfer cancelled") throw error;
        showToast("Transfer cancelled", "info");
      }
    } finally {
      unlisten();
      if (this.filesTransfer?.id === id) {
        this.filesTransfer = null;
        this.publishFilesTransfer();
      }
      if (direction === "upload") this.refreshFilesAfterUpload(sessionId, remotePath);
    }
  }

  async cancelFileTransfer(sessionId: number, transferId: string): Promise<void> {
    if (!this.ownsFilesSession(sessionId) || this.filesTransfer?.id !== transferId ||
        !this.filesTransfer.cancellable || this.filesTransfer.cancelling) return;
    this.filesTransfer = { ...this.filesTransfer, cancelling: true };
    this.publishFilesTransfer();
    if (this.filesFolder?.id === transferId) {
      const folder = this.filesFolder;
      folder.cancelled = true;
      folder.abort.abort();
      if (!folder.active || folder.cancelSent) return;
      folder.cancelSent = true;
      try {
        await sftpCancel(transferId, true);
      } catch (error) {
        log.warn(LogTag.Terminal, `Could not cancel folder transfer: ${String(error)}`);
        showToast(`Could not cancel active file: ${String(error)}`, "error");
      }
      return;
    }
    try {
      await sftpCancel(transferId);
    } catch (error) {
      if (this.filesTransfer?.id === transferId) {
        this.filesTransfer = { ...this.filesTransfer, cancelling: false };
        this.publishFilesTransfer();
        showToast(`Could not cancel transfer: ${String(error)}`, "error");
      }
    }
  }

  async navigateFiles(sessionId: number | null, path: string | null): Promise<void> {
    if (!this.panelActive || !getSidePanelState().open || getSidePanelState().mode !== "files") return;
    if (sessionId !== this.channel.sessionId) return;
    if (sessionId === null || this.channel.state !== "connected") {
      setSidePanelError("Connect to a host to browse files.");
      return;
    }
    if (this.filesTreeSessionId !== sessionId) {
      this.filesTreeSessionId = sessionId;
      this.filesTreeGeneration++;
      this.filesTree = null;
    }
    const seq = ++this.filesLoadSeq;
    this.filesNavigationSeq = seq;
    const current = () => seq === this.filesLoadSeq && this.panelActive &&
      this.channel.sessionId === sessionId && this.channel.state === "connected" &&
      getSidePanelState().open && getSidePanelState().mode === "files";
    const snapshot = getSidePanelState().snapshot;
    const previous = snapshot.kind === "files" && snapshot.sessionId === sessionId ? snapshot : null;
    setSidePanelSnapshot(previous
      ? { ...previous, loadingPath: path ?? previous.directory.path, transfer: this.filesTransfer ?? undefined, error: undefined }
      : { kind: "placeholder", text: "Loading remote files..." });
    try {
      const directory = await sftpList(sessionId, path);
      if (!current()) return;
      this.filesPath = directory.path;
      this.filesTreeSessionId = sessionId;
      this.filesTreeGeneration++;
      this.filesTree = {
        rootPath: directory.path,
        branches: { [directory.path]: { expanded: true, entries: directory.entries } },
      };
      setSidePanelSnapshot({
        kind: "files", sessionId, directory, tree: this.filesTree, transfer: this.filesTransfer ?? undefined,
      });
    } catch (error) {
      if (!current()) return;
      const message = `Could not browse files: ${String(error)}`;
      if (previous) setSidePanelSnapshot({
        ...previous, tree: this.filesTree ?? previous.tree,
        loadingPath: undefined, transfer: this.filesTransfer ?? undefined, error: message,
      });
      else setSidePanelError(message);
    } finally {
      if (this.filesNavigationSeq === seq) {
        this.filesNavigationSeq = null;
        this.refreshFilesAfterUpload(sessionId);
      }
    }
  }

  async toggleFilesDirectory(sessionId: number, path: string): Promise<void> {
    const state = getSidePanelState();
    const snapshot = state.snapshot;
    const tree = this.filesTree;
    if (!this.ownsFilesSession(sessionId) || !state.open || state.mode !== "files" ||
        snapshot.kind !== "files" || snapshot.sessionId !== sessionId ||
        this.filesTreeSessionId !== sessionId || !tree || !isRemotePathWithin(path, tree.rootPath)) return;

    const parentPath = remoteParentPath(path);
    const name = path.slice(parentPath === "/" ? 1 : parentPath.length + 1);
    if (!tree.branches[parentPath]?.entries?.some((entry) => entry.kind === "directory" && entry.name === name)) return;

    const branch = tree.branches[path] ?? { expanded: false };
    if (branch.loading) {
      this.filesTree = {
        ...tree,
        branches: { ...tree.branches, [path]: { ...branch, expanded: !branch.expanded } },
      };
      this.publishFilesTree(sessionId);
      return;
    }
    if (branch.expanded && !branch.error) {
      this.filesTree = { ...tree, branches: { ...tree.branches, [path]: { ...branch, expanded: false } } };
      this.publishFilesTree(sessionId);
      return;
    }
    if (branch.entries && !branch.error) {
      this.filesTree = { ...tree, branches: { ...tree.branches, [path]: { ...branch, expanded: true } } };
      this.publishFilesTree(sessionId);
      return;
    }

    const generation = this.filesTreeGeneration;
    this.filesTree = {
      ...tree,
      branches: { ...tree.branches, [path]: { ...branch, expanded: true, loading: true, error: undefined } },
    };
    this.publishFilesTree(sessionId);
    const current = () => generation === this.filesTreeGeneration &&
      this.channel.state === "connected" && this.channel.sessionId === sessionId &&
      this.filesTreeSessionId === sessionId;
    try {
      const directory = await sftpList(sessionId, path);
      if (!current() || !this.filesTree) return;
      const latestBranch = this.filesTree.branches[path] ?? { expanded: true };
      this.filesTree = {
        ...this.filesTree,
        branches: {
          ...this.filesTree.branches,
          [path]: { ...latestBranch, entries: directory.entries, loading: false, error: undefined },
        },
      };
      this.publishFilesTree(sessionId);
    } catch (error) {
      if (!current() || !this.filesTree) return;
      const latestBranch = this.filesTree.branches[path] ?? { expanded: true };
      this.filesTree = {
        ...this.filesTree,
        branches: {
          ...this.filesTree.branches,
          [path]: { ...latestBranch, loading: false, error: String(error) },
        },
      };
      this.publishFilesTree(sessionId);
    }
  }

  private publishFilesTree(sessionId: number): void {
    const state = getSidePanelState();
    if (!this.ownsFilesSession(sessionId) || !state.open || state.mode !== "files") return;
    const snapshot = state.snapshot;
    if (snapshot.kind === "files" && snapshot.sessionId === sessionId && this.filesTree) {
      setSidePanelSnapshot({ ...snapshot, tree: this.filesTree });
    }
  }

  private setPanelMode(mode: "kb" | "replay") {
    setSidePanelMode(mode);
    if (mode === "kb") this.updateSidebarPlaceholder();
    else void this.showReplayPanel();
  }

  /** Load the replay list into the panel for this session's platform. */
  private async showReplayPanel(): Promise<void> {
    if (!this.panelActive || !getSidePanelState().open) return;
    // A late completion from a tab that has since given up the panel would
    // otherwise replace the active host's list (or its error) with this one's.
    const seq = ++this.replayLoadSeq;
    const stillOwner = () =>
      seq === this.replayLoadSeq &&
      this.panelActive &&
      getSidePanelState().open &&
      getSidePanelState().mode === "replay";
    const platform = this.host?.platform ?? "";
    let items: ReplayCommand[];
    try {
      items = await replayList();
    } catch (e) {
      if (!stillOwner()) return;
      setSidePanelError(`Failed to load Command Replay: ${e}`);
      return;
    }
    if (!stillOwner()) return;
    this.replayItems = items;
    setSidePanelSnapshot({ kind: "replay", items, platform });
  }

  private openReplaySaveDialog(): void {
    new ReplaySaveDialog("", this.host?.platform ?? "linux-bash", () => {
      if (getSidePanelState().open && getSidePanelState().mode === "replay") {
        void this.showReplayPanel();
      }
    }).open();
  }

  // ─── Panel commands from the undocked window (plan 066) ────────────
  // The undocked window carries only action ids across IPC; these resolve
  // them against the active session, which is the tab the docked panel
  // would be showing (ADR-013).

  /** Send a KB detail example to the remote device. */
  runExampleCommand(command: string): void {
    if (this.channel.state !== "connected") return;
    this.sendData(command + "\r");
    if (command.trim()) this.controller.noteCommandSubmitted();
    this.terminal?.focus();
  }

  /** Play a saved command by id. */
  playReplayById(id: string): void {
    const cmd = this.replayItems.find((c) => c.id === id);
    if (cmd) this.playReplay(cmd);
  }

  /** Open the replay save dialog with no prefilled command. */
  openReplaySave(): void {
    this.openReplaySaveDialog();
  }

  /** Reload the replay list (App, after a tab takes over the panel). */
  refreshReplayPanel(): Promise<void> {
    return this.showReplayPanel();
  }

  refreshEventsPanel(): void {
    if (!this.panelActive || getSidePanelState().mode !== "events" || !this.events) return;
    setSidePanelSnapshot(this.events.snapshot());
  }

  filterEvents(owner: string, query: string, ruleId?: string, checked?: boolean, queryId?: string): void {
    this.events?.filter(owner, query, ruleId, checked, queryId);
  }

  navigateEvent(owner: string, target: string): void {
    this.events?.navigate(owner, target);
  }

  /** Session-only text match added from the panel; never saved to disk. */
  addTemporaryEvent(owner: string, text: string): void {
    this.events?.addTemporary(owner, text);
  }

  removeTemporaryEvent(owner: string, id: string): void {
    this.events?.removeTemporary(owner, id);
  }

  /**
   * The active tab owns the app-wide panel: only it publishes content, so the
   * panel's subject follows the tab the way ADR-013 requires.
   */
  setPanelActive(active: boolean): void {
    if (this.panelActive === active) return;
    this.panelActive = active;
    if (!active) {
      // Any load still in flight belongs to the tab that just gave the panel up.
      this.replayLoadSeq++;
      this.filesLoadSeq++;
      // Cleared only when this view is still the published owner, so activation
      // order cannot wipe the incoming tab's NetBox subject — even when two
      // duplicate sessions share the same NetBox host id.
      clearSidePanelNetboxHost(this);
      return;
    }
    this.publishNetboxHost();
    if (getSidePanelState().mode === "files") {
      setSidePanelSnapshot({ kind: "placeholder", text: "Loading remote files..." });
    }
    this.applyPanelState(getSidePanelState());
    const state = getSidePanelState();
    if (!state.open) return;
    if (state.mode === "replay") void this.showReplayPanel();
    else if (state.mode === "events") this.refreshEventsPanel();
    else if (state.mode === "files") void this.refreshFilesPanel();
    else this.updateSidebarPlaceholder();
  }

  /**
   * Tell the retro pass whether this tab is the one the user can see. Enabling
   * the highlight while the tab is hidden leaves the pass pending; the next
   * time the tab is shown, it colours the recent window then.
   */
  setShown(shown: boolean): void {
    this.retroScheduler?.setShown(shown);
  }

  /** Publish this view's host as the panel subject while it owns the panel. */
  private publishNetboxHost(): void {
    if (!this.panelActive) return;
    const host = this.host;
    setSidePanelNetboxHost(
      host && isNetboxHost(host) ? host.id : null,
      this,
      host?.display_name ?? null,
    );
  }

  private esc(s: string): string {
    return escHtml(s);
  }

  /** Play a replay command: prompt for variables if needed, then insert. */
  private playReplay(cmd: ReplayCommand) {
    if (this.channel.state !== "connected") return;
    if (cmd.variables.length === 0) {
      this.insertReplayCommand(cmd.command);
      return;
    }
    this.promptReplayVariables(cmd);
  }

  private promptReplayVariables(cmd: ReplayCommand) {
    const content = `
      <h2 id="rpv-title">Command Variables</h2>
      <p class="replay-dialog-hint"><code>${this.esc(cmd.command)}</code></p>
      ${cmd.variables
        .map(
          (v) => `
        <label>
          <span>${this.esc(v.name)}</span>
          <input type="text" class="form-input rpv-input" data-name="${this.esc(v.name)}"
                 spellcheck="false" autocomplete="off" />
        </label>`,
        )
        .join("")}
      <div class="form-errors rpv-errors" role="alert"></div>
      <div class="form-actions">
        <button type="button" class="btn-text rpv-cancel">Cancel</button>
        <button type="button" class="btn-primary rpv-play">Play</button>
      </div>
    `;
    const modal = openModal({
      panelClass: "replay-dialog",
      content,
      initialFocus: ".rpv-input",
      onDismiss: () => modal.close(),
    });
    modal.panel.setAttribute("aria-labelledby", "rpv-title");
    const close = () => modal.close();
    modal.panel.querySelector(".rpv-cancel")?.addEventListener("click", close);
    const play = () => {
      const values: Record<string, string> = {};
      modal.panel.querySelectorAll<HTMLInputElement>(".rpv-input").forEach((inp) => {
        values[inp.dataset.name ?? ""] = inp.value;
      });
      let filled: string;
      try {
        filled = substitute(cmd.command, cmd.variables, values);
      } catch (e) {
        const errEl = modal.panel.querySelector<HTMLElement>(".rpv-errors");
        if (errEl) errEl.textContent = `Missing value: ${(e as Error).message}`;
        return;
      }
      close();
      this.insertReplayCommand(filled);
    };
    modal.panel.querySelector(".rpv-play")?.addEventListener("click", play);
    modal.panel.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        play();
      }
    });
  }

  /** Insert a command at the terminal prompt without executing it. */
  private insertReplayCommand(text: string) {
    if (this.channel.state !== "connected" || !this.channel.sessionId) return;
    this.sendData(text);
    this.terminal?.focus();
  }

  // ─── Line timestamps ─────────────────────────────────────────────

  /**
   * Container font-size drives the ch-based gutter width; background keeps
   * the gutter seamless when terminal theme differs from app theme.
   */
  private syncTerminalChrome() {
    const container = this.$(".tv-terminal");
    if (!container) return;
    container.style.fontSize = `${this.fontSize}px`;
    const bg = TERMINAL_THEMES[getTerminalTheme()].background;
    if (bg) container.style.backgroundColor = bg;
  }

  private syncTimestamps() {
    const on = getTimestampsEnabled();
    const format = getTimestampFormat();
    const container = this.$(".tv-terminal");
    container?.classList.toggle("timestamps-on", on);
    if (container) container.dataset.tsFormat = format;
    this.timestampGutter?.applyFormat(format);
    this.onControlsChange?.();
  }

  private syncSuggestions() {
    this.suggestionsEnabled = getSuggestionsEnabled();
    this.controller.setSuggestionsEnabled(this.suggestionsEnabled);
    this.onControlsChange?.();
    if (!this.suggestionsEnabled) return;
    this.controller.refresh();
  }

  private syncGhostText() {
    this.controller.setGhostTextEnabled(getGhostTextEnabled());
    this.onControlsChange?.();
    // On re-queries without retyping; off has already hidden the ghost.
    this.controller.refresh();
  }

  private syncAutoCopy() {
    this.onControlsChange?.();
  }

  private syncHighlight() {
    this.onControlsChange?.();
  }

  /**
   * One-off retro pass over the recent scrollback. The forward path skips
   * passthrough and sessions without a platform profile; this mirrors that.
   * Nothing here runs on output or while the toggle is already on.
   */
  private applyRetroHighlight(): void {
    if (!this.retroHighlighter || this.highlightRules.length === 0) return;
    if (this.tracker.isPassthrough) return;
    const count = this.retroHighlighter.apply(this.highlightRules);
    if (count > 0) log.info(LogTag.Terminal, `Retro output highlight: ${count} span(s)`);
  }

  /** Drop every highlight decoration — forward paint and retro window alike. */
  private clearHighlights(): void {
    if (this.retroResizeTimer !== null) {
      window.clearTimeout(this.retroResizeTimer);
      this.retroResizeTimer = null;
    }
    this.retroHighlighter?.reset();
  }

  /** Point the next output write's start row at the current cursor row. */
  private anchorWriteStart(): void {
    if (!this.terminal) return;
    this.writeStartMarker?.dispose();
    const marker = this.terminal.registerMarker(0);
    this.writeStartMarker = marker.isDisposed ? null : marker;
  }

  /**
   * A column reflow moves text within the buffer. Markers follow the row but
   * not the character column, so an old decoration can point at different
   * cells. Once the layout settles, drop every highlight decoration and
   * reapply the retro window to the reflowed buffer while the feature is on.
   * With the feature off the stale overlays are dropped rather than re-created
   * against output that arrived plain.
   */
  private handleRetroResize(cols: number): void {
    const previous = this.retroColumns;
    this.retroColumns = cols;
    if (previous === null || previous === cols) return;
    if (!this.retroHighlighter?.hasDecorations()) return;

    if (this.retroResizeTimer !== null) window.clearTimeout(this.retroResizeTimer);
    this.retroResizeTimer = window.setTimeout(() => {
      this.retroResizeTimer = null;
      this.retroHighlighter?.reset();
      if (getOutputHighlightEnabled()) this.applyRetroHighlight();
    }, 150);
  }

  // ─── Controls (the session tab bar's menu) ───────────────────────

  /**
   * Mode the prompt tracker last detected. "" until the first prompt matches
   * on a platform with prompt patterns; a platform with none reports its
   * default_mode from connect, because that is its only mode.
   */
  get detectedMode(): string {
    return this.currentMode;
  }

  getControlState(): TerminalControlState {
    const highlightAvailable = this.outputHighlighter !== null;
    return {
      timestamps: getTimestampsEnabled(),
      suggestions: getSuggestionsEnabled(),
      ghostText: getGhostTextEnabled(),
      autoCopy: getAutoCopyEnabled(),
      highlight: highlightAvailable && getOutputHighlightEnabled(),
      highlightAvailable,
      theme: getTerminalTheme(),
    };
  }

  toggleTimestamps(): void {
    setTimestampsEnabled(!getTimestampsEnabled());
  }

  toggleSuggestions(): void {
    setSuggestionsEnabled(!getSuggestionsEnabled());
  }

  toggleGhostText(): void {
    setGhostTextEnabled(!getGhostTextEnabled());
  }

  toggleAutoCopy(): void {
    setAutoCopyEnabled(!getAutoCopyEnabled());
  }

  /** No-op when the host has no highlighter — the menu item is disabled then. */
  toggleOutputHighlight(): void {
    if (this.outputHighlighter === null) return;
    setOutputHighlightEnabled(!getOutputHighlightEnabled());
  }

  cycleTerminalTheme(): void {
    setTerminalTheme(nextTerminalTheme(getTerminalTheme()));
  }

  // ─── Zoom ────────────────────────────────────────────────────────

  applyTerminalTheme(t: TerminalTheme) {
    if (this.terminal) this.terminal.options.theme = TERMINAL_THEMES[t];
    this.syncTerminalChrome();
  }

  /** Explicit refit for callers outside this view (tab activation). */
  fit() {
    this.refit();
  }

  /**
   * The one refit path. A hidden tab reports a zero box, and fitting that would
   * collapse the grid to xterm's minimum and PTY-resize the remote to it, so an
   * unmeasured container is left alone until it is shown.
   */
  private refit(): void {
    const container = this.$(".tv-terminal");
    if (!container || container.clientWidth === 0 || container.clientHeight === 0) return;
    this.fitAddon?.fit();
    this.ghostText?.reposition();
    this.dropdown?.reposition();
  }

  /**
   * Cursor cell and grid metrics for the suggestion overlay. The dropdown
   * anchors to the typed line, so it reads the same cell grid the ghost text
   * does; the screen box is measured live so a resize, a font change or the
   * sidebar pushing the terminal lands without a second source of truth.
   */
  private dropdownAnchor(): DropdownAnchor | null {
    const terminal = this.terminal;
    const container = this.$(".tv-terminal");
    const screenEl = container?.querySelector<HTMLElement>(".xterm-screen");
    if (!terminal || !container || !screenEl) return null;
    const cols = terminal.cols;
    const rows = terminal.rows;
    if (cols <= 0 || rows <= 0) return null;
    const screen = screenEl.getBoundingClientRect();
    const origin = container.getBoundingClientRect();
    const buffer = terminal.buffer.active;
    return {
      col: buffer.cursorX,
      row: buffer.cursorY,
      cellWidth: screen.width / cols,
      cellHeight: screen.height / rows,
      containerWidth: screen.width,
      containerHeight: screen.height,
      originX: screen.left - origin.left,
      originY: screen.top - origin.top,
    };
  }

  focus() {
    this.terminal?.focus();
  }

  applyFontSize(px: number) {
    this.fontSize = px;
    if (this.terminal) this.terminal.options.fontSize = px;
    this.syncTerminalChrome();
  }

  // Reading Comfort: apply xterm line-height (em) + letter-spacing (px). Both
  // reach fit() through the screen-box observation.
  syncReadingComfort() {
    if (!this.terminal) return;
    const rc = getReadingComfortState();
    this.terminal.options.lineHeight = rc ? rc.lineHeight : 1;
    this.terminal.options.letterSpacing = rc ? rc.letterSpacing : 0;
  }

  // ─── Cleanup ─────────────────────────────────────────────────────

  private notifyConnectedOnce() {
    const callback = this.onConnectedOnce;
    this.onConnectedOnce = null;
    if (!callback) return;
    this.runConnectedCallback(callback);
  }

  private runConnectedCallback(callback: () => void) {
    try {
      callback();
    } catch (err) {
      log.warn(LogTag.Terminal, "Connected callback failed:", err);
    }
  }

  private cleanup() {
    this.onConnectedOnce = null;
    this.events?.dispose();
    this.events = null;
    if (this.panelActive && getSidePanelState().mode === "events") {
      setSidePanelSnapshot({ kind: "placeholder", text: "No active session. Open a terminal to see events." });
    }
    this.hideContextMenu();
    this.authInteractive = false;
    this.reconnectSeparatorPending = false;
    this.reconnectLoop.cancel();
    // Close a lingering TOFU dialog if the session was cancelled/torn down
    // while it was open (its backend wait fails safe on its own anyway).
    if (this.tofuDialogClose) {
      this.tofuDialogClose();
      this.tofuDialogClose = null;
    }
    // A paste confirmation has no sink once the session is gone.
    this.closePasteDialog();
    this.channel.dispose();
    this.outputDecoder.reset();

    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.ctrlWHandler) {
      window.removeEventListener("keydown", this.ctrlWHandler);
      this.ctrlWHandler = null;
    }
    if (this.themeChangeHandler) {
      window.removeEventListener("comnd:terminal-theme", this.themeChangeHandler);
      this.themeChangeHandler = null;
    }
    if (this.fontChangeHandler) {
      window.removeEventListener("comnd:terminal-font-size", this.fontChangeHandler);
      this.fontChangeHandler = null;
    }
    if (this.unbindScrollback) {
      this.unbindScrollback();
      this.unbindScrollback = null;
    }
    if (this.readingComfortHandler) {
      window.removeEventListener("comnd:reading-comfort", this.readingComfortHandler);
      this.readingComfortHandler = null;
    }
    if (this.timestampsChangeHandler) {
      window.removeEventListener("comnd:timestamps", this.timestampsChangeHandler);
      this.timestampsChangeHandler = null;
    }
    if (this.timestampsFormatHandler) {
      window.removeEventListener("comnd:timestamps-format", this.timestampsFormatHandler);
      this.timestampsFormatHandler = null;
    }
    if (this.suggestionsChangeHandler) {
      window.removeEventListener("comnd:suggestions", this.suggestionsChangeHandler);
      this.suggestionsChangeHandler = null;
    }
    if (this.ghostTextChangeHandler) {
      window.removeEventListener("comnd:ghost-text", this.ghostTextChangeHandler);
      this.ghostTextChangeHandler = null;
    }
    if (this.autoCopyChangeHandler) {
      window.removeEventListener("comnd:auto-copy", this.autoCopyChangeHandler);
      this.autoCopyChangeHandler = null;
    }
    if (this.highlightChangeHandler) {
      window.removeEventListener("comnd:output-highlight", this.highlightChangeHandler);
      this.highlightChangeHandler = null;
    }
    if (this.shortcutsChangeHandler) {
      window.removeEventListener("comnd:shortcuts", this.shortcutsChangeHandler);
      this.shortcutsChangeHandler = null;
    }
    if (this.autoReconnectChangeHandler) {
      window.removeEventListener("comnd:auto-reconnect", this.autoReconnectChangeHandler);
      this.autoReconnectChangeHandler = null;
    }

    this.timestampGutter?.dispose();
    this.timestampGutter = null;
    if (this.retroResizeTimer !== null) {
      window.clearTimeout(this.retroResizeTimer);
      this.retroResizeTimer = null;
    }
    this.retroColumns = null;
    this.writeStartMarker?.dispose();
    this.writeStartMarker = null;
    this.retroHighlighter?.dispose();
    this.retroHighlighter = null;
    this.retroScheduler?.dispose();
    this.retroScheduler = null;
    this.highlightRules = [];
    if (this.pagerCheckTimer !== null) {
      window.clearTimeout(this.pagerCheckTimer);
      this.pagerCheckTimer = null;
    }
    this.writeParsedSubscription?.dispose();
    this.writeParsedSubscription = null;
    this.bufferChangeSubscription?.dispose();
    this.bufferChangeSubscription = null;
    this.controller.dispose();
    this.ghostText?.destroy();
    this.ghostText = null;
    this.dropdown?.destroy();
    this.dropdown = null;
    this.outputHighlighter = null;
    this.panelUnsubscribe?.();
    this.panelUnsubscribe = null;
    this.panelHandlers = null;
    this.renderedPanelSnapshot = null;
    // The session is ending, so its held NetBox summaries go with it; if this
    // view was the pane's subject, the page falls back to its empty state.
    releaseSidePanelNetboxSession(this);
    this.panelActive = false;
    this.platformIndex = null;
    document.body.classList.remove("tv-resizing");

    if (window.__comndTerminal === this.terminal) {
      delete window.__comndTerminal;
    }
    this.terminal?.dispose();
    this.terminal = null;
    this.fitAddon = null;
    this.host = null;
  }

  // ─── Output pane ─────────────────────────────────────────────────

  private renderOutputPane(): void {
    const outputEl = this.$(".tv-overlay-output");
    const textEl = this.$(".tv-output-text");
    if (!outputEl || !textEl) return;
    outputEl.classList.remove("hidden");
    textEl.textContent = this.outputBuffer.join("");
    outputEl.scrollTop = outputEl.scrollHeight;
  }

  /** Empties the output buffer and hides the output pane overlay. */
  clearOutputBuffer(): void {
    this.outputBuffer = [];
    const outputEl = this.$(".tv-overlay-output");
    if (outputEl) {
      outputEl.classList.add("hidden");
    }
  }

  /**
   * Replay overlay-buffered connect output into the terminal and drop
   * the pane copy — used when a browser-auth URL round restored the
   * overlay and the next auth round brings interactive mode back: the
   * prompt text arrived while the overlay was up and must be visible
   * before the user answers.
   */
  private flushOutputBufferToTerminal(): void {
    if (this.outputBuffer.length === 0) return;
    this.terminal?.write(this.outputBuffer.join(""));
    this.clearOutputBuffer();
  }

}
