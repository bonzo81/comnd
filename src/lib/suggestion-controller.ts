/**
 * SuggestionController â€” owns the suggestion pipeline state and logic.
 *
 * Extracted from TerminalView: the shadow buffer + echo tracker + engine,
 * the debounce â†’ query â†’ ghost/dropdown dispatch, and the output-side
 * suggestion logic (echo re-sync, receivingOutput burst timer). TerminalView
 * keeps rendering and I/O only; widgets arrive as accessors because they are
 * re-created on every reconnect.
 */

import { log, LogTag } from "./logger";
import { ShadowBuffer, MAX_SHADOW_LEN } from "./shadow-buffer";
import type { LineTracker } from "./line-tracker";
import {
  SuggestionEngine,
  ghostPayloadFor,
  type SuggestionResult,
} from "./suggestion-engine";
import { GhostText, GhostPayload, ghostPayloadAcceptText } from "./ghost-text";
import { Dropdown } from "./dropdown";
import type { Command, PlatformIndex } from "./tauri-api";

export interface ControllerUi {
  isSidebarOpen: () => boolean;
  dismissSidebar: () => void;
  toggleSuggestions: () => void;
}

export interface ControllerDeps {
  /** Send bytes to the current SSH session. */
  send: (data: string) => void;
  /** Shared line tracker — view constructs it once per session; it is never
   *  re-created on reconnect (unlike ghost/dropdown), so it's a plain field. */
  tracker: LineTracker;
  /** Live widgets — accessors, not fields; re-created on reconnect. */
  ghost: () => GhostText | null;
  dropdown: () => Dropdown | null;
  /** Show command detail / placeholder in the side panel. */
  sidebar: { detail: (cmd: Command) => void; placeholder: () => void };
  ui: ControllerUi;
  /** Control byte that toggles auto-suggestions — the view supplies the
   *  registry-resolved byte (toggle-suggestions default Ctrl+Space →
   *  "\x00"). Null = the binding was rebound to a combo with no control
   *  byte; nothing toggles and the raw key passes through to the remote.
   *  Absent dep keeps the historical "\x00" (plan 058 phase 4). */
  suggestionsToggleByte?: () => string | null;
  onCommandSubmitted?: () => void;
}

type ShadowOp =
  | { op: "append"; ch: string }
  | { op: "backspace" }
  | { op: "reset" };

type RouteAction =
  | { kind: "noop" }
  | { kind: "send"; data: string }
  | { kind: "acceptDropdown" }
  | { kind: "acceptGhost" }
  | { kind: "acceptNextWord"; fallback: string };

interface RouteDecision {
  action: RouteAction;
  shadowOps: ShadowOp[];
  markCursorMoved?: boolean;
  hideGhost?: boolean;
  hideDropdown?: boolean;
  dismissSidebar?: boolean;
  toggleSuggestions?: boolean;
  moveDropdown?: "up" | "down";
}

const LINE_EDIT = new Set([
  "\x1b[D", // left
  "\x1b[C", // right
  "\x1b[H", // home
  "\x1b[F", // end
  "\x1b[1~", // delete
  "\x1b[4~", // insert
  "\x15", // Ctrl+U
  "\x17", // Ctrl+W
  "\x04", // Ctrl+D
]);

const ALT_ARROW_RIGHT = ["\x1b[1;3C", "\x1b\x1b[C", "\x1b\x1b[1;3C"];

/**
 * The remote's current input line: everything after the mirror's last CR or
 * LF. A multi-line paste leaves earlier lines in the mirror, but suggestions
 * only ever describe the line the cursor is on.
 */
function currentLine(text: string): string {
  const cut = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
  return cut >= 0 ? text.slice(cut + 1) : text;
}

function routeKeystroke(
  data: string,
  view: {
    dropdownVisible: boolean;
    ghostShowing: boolean;
    sidebarOpen: boolean;
    /** Registry-resolved suggestions toggle byte. Null = the binding is
     *  inert (rebound to a combo with no control byte): the raw key
     *  falls through to the remote like any other byte. */
    toggleByte: string | null;
  },
): RouteDecision {
  if (data === "\t") {
    if (view.dropdownVisible) return { action: { kind: "acceptDropdown" }, shadowOps: [] };
    if (view.ghostShowing) return { action: { kind: "acceptGhost" }, shadowOps: [] };
    return { action: { kind: "send", data }, shadowOps: [{ op: "reset" }] };
  }

  // Enter accepts the highlighted row instead of submitting the partial
  // command; with no dropdown open it falls through and submits as usual.
  if (data === "\r" && view.dropdownVisible)
    return { action: { kind: "acceptDropdown" }, shadowOps: [] };

  if (data === "\x1b") {
    if (view.dropdownVisible) return { action: { kind: "noop" }, shadowOps: [], hideDropdown: true };
    if (view.sidebarOpen) return { action: { kind: "noop" }, shadowOps: [], dismissSidebar: true };
    const r = defaultRoute(data);
    if (view.ghostShowing) r.hideGhost = true;
    return r;
  }

  if (view.toggleByte !== null && data === view.toggleByte)
    return { action: { kind: "noop" }, shadowOps: [], toggleSuggestions: true };

  if (view.dropdownVisible && data === "\x1b[A")
    return { action: { kind: "noop" }, shadowOps: [], moveDropdown: "up" };
  if (view.dropdownVisible && data === "\x1b[B")
    return { action: { kind: "noop" }, shadowOps: [], moveDropdown: "down" };

  if (ALT_ARROW_RIGHT.includes(data))
    return { action: { kind: "acceptNextWord", fallback: data }, shadowOps: [] };

  return defaultRoute(data);
}

function defaultRoute(data: string): RouteDecision {
  const r: RouteDecision = { action: { kind: "send", data }, shadowOps: [] };

  if (data === "\r") {
    r.shadowOps = [{ op: "reset" }];
    r.hideGhost = true;
    r.hideDropdown = true;
  } else if (data === "\x7f" || data === "\b") {
    r.shadowOps = [{ op: "backspace" }];
  } else if (data === "\x03") {
    r.shadowOps = [{ op: "reset" }];
    r.hideGhost = true;
    r.hideDropdown = true;
  } else if (data === "\x1b[A" || data === "\x1b[B") {
    r.shadowOps = [{ op: "reset" }];
    r.hideGhost = true;
  } else if (LINE_EDIT.has(data)) {
    r.markCursorMoved = true;
    r.hideGhost = true;
    r.hideDropdown = true;
  } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
    r.shadowOps = [{ op: "append", ch: data }];
  } else if (data.length > 1 && !data.startsWith("\x1b")) {
    for (const ch of data) {
      if (ch.charCodeAt(0) >= 32) r.shadowOps.push({ op: "append", ch });
    }
  }

  return r;
}

export class SuggestionController {
  private engine = new SuggestionEngine();
  private shadowBuffer: ShadowBuffer;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private outputTimer: ReturnType<typeof setTimeout> | null = null;
  private receivingOutput = false;
  private secretInputActive = false;
  // True when line-editing keys made the shadow buffer untrustworthy â€”
  // suggestions suppressed until next Enter/Ctrl+C/prompt or echo re-sync.
  private cursorMoved = false;
  // Output arrived after the latest line-editing key. A settle for output that
  // predates the key would reconcile against the pre-edit echo and then let the
  // repaint land on a trusted buffer, so it must not restore trust.
  private outputSinceCursorMove = false;
  // Typed while the buffer was untrusted and not yet shown by the echo.
  private unEchoedInput = "";
  private suggestionsEnabled = false;
  // Mirror of the tracker's interactive state, so a rising edge hides the
  // widgets once instead of on every output chunk. The gate itself always
  // reads the live tracker flag.
  private interactiveSuppressed = false;
  // Inline ghost text is an independent preference. Defaults on so a
  // directly-constructed controller keeps its historical behaviour; the view
  // always applies the stored value before a session accepts keystrokes.
  private ghostTextEnabled = true;
  private connected = false;
  /** Counts dropdown selection reports, so a query knows the report already
   *  rebuilt the ghost and does not render it twice. */
  private selectionReportSeq = 0;
  private readonly deps: ControllerDeps;

  constructor(deps: ControllerDeps) {
    this.deps = deps;
    // Shadow buffer updates are the debounce trigger â€” no currentInput mirror.
    this.shadowBuffer = new ShadowBuffer((text) => this.debounceSuggestionQuery(text));
    // Echo re-sync waits for the tracker's idle tick — see onStreamSettled.
    deps.tracker.setSettledListener(() => this.onStreamSettled());
    // A suppression transition can happen without an output chunk (the 2 s
    // passthrough timer); hide the surfaces as soon as it does.
    deps.tracker.setSuppressionListener(() => this.onSuppressionStateChanged());
  }

  // â”€â”€â”€ Configuration â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  loadCommands(
    commands: Command[],
    platform: string,
    negationPrefix: string | null,
    hostVersion?: string | null,
  ): void {
    this.engine.loadCommands(commands, platform, negationPrefix, hostVersion);
  }

  setPlatformIndex(idx: PlatformIndex | null): void {
    // Single source for prefixCommands (plan Â§2): derive from the index.
    this.engine.setPrefixCommands(idx?.prefix_commands ?? {});
  }

  setMode(mode: string): void {
    this.engine.setMode(mode);
  }

  setConnected(connected: boolean): void {
    this.connected = connected;
    if (!connected) {
      this.secretInputActive = false;
      this.interactiveSuppressed = false;
    }
  }

  setSuggestionsEnabled(enabled: boolean): void {
    this.suggestionsEnabled = enabled;
    if (!enabled) this.deps.dropdown()?.hide();
  }

  setGhostTextEnabled(enabled: boolean): void {
    this.ghostTextEnabled = enabled;
    if (!enabled) this.deps.ghost()?.hide();
  }

  get input(): string {
    return this.shadowBuffer.content;
  }

  get isReceivingOutput(): boolean {
    return this.receivingOutput;
  }

  get buffer(): ShadowBuffer {
    return this.shadowBuffer;
  }

  /** True while a detected secret prompt owns the input line. */
  get isSecretInputActive(): boolean {
    return this.secretInputActive;
  }

  // â”€â”€â”€ Keystrokes â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  keyIn(data: string): void {
    if (!this.connected) return;

    const ghost = this.deps.ghost();
    const dropdown = this.deps.dropdown();
    // Registry-resolved toggle byte (plan 058 phase 4): an absent dep keeps
    // the historical Ctrl+Space byte; a dep returning null means the
    // binding is inert — the raw byte passes through to the remote.
    const toggleByte = this.deps.suggestionsToggleByte
      ? this.deps.suggestionsToggleByte()
      : "\x00";
    const r = routeKeystroke(data, {
      dropdownVisible: !this.secretInputActive && (dropdown?.isVisible() ?? false),
      ghostShowing: this.ghostTextEnabled && !this.secretInputActive && (ghost?.isShowing() ?? false),
      sidebarOpen: this.deps.ui.isSidebarOpen(),
      toggleByte,
    });

    switch (r.action.kind) {
      case "noop":
        break;
      case "send":
        this.deps.send(r.action.data);
        if (r.action.data === "\r"
          && (this.shadowBuffer.content.trim()
            || this.deps.tracker.contentAfter(this.deps.tracker.lastPrompt, "")?.trim())) {
          this.noteCommandSubmitted();
        }
        break;
      case "acceptDropdown":
        this.acceptDropdownSelection();
        break;
      case "acceptGhost": {
        this.cancelPendingQuery();
        const rem = ghost?.getCurrentRemainder();
        if (rem) {
          this.deps.send(rem);
          this.keepAcceptedLine(rem);
        }
        ghost?.hide();
        break;
      }
      case "acceptNextWord": {
        const word = this.ghostTextEnabled && ghost?.isShowing() ? ghost.acceptNextWord() : null;
        if (word) {
          this.deps.send(word);
          this.shadowBuffer.appendAll(word);
        } else {
          this.deps.send(r.action.fallback);
        }
        break;
      }
    }

    if (!this.secretInputActive) {
      for (const op of r.shadowOps) {
        if (op.op === "append") {
          this.shadowBuffer.append(op.ch);
          if (this.cursorMoved) this.unEchoedInput += op.ch;
        } else if (op.op === "backspace") {
          this.shadowBuffer.backspace();
          if (this.cursorMoved) this.unEchoedInput = this.unEchoedInput.slice(0, -1);
        } else if (op.op === "reset") this.reset();
      }
    }

    if (!this.secretInputActive && r.markCursorMoved) this.markCursorMoved();
    if (r.moveDropdown === "up") dropdown?.moveUp();
    else if (r.moveDropdown === "down") dropdown?.moveDown();
    if (r.hideGhost) ghost?.hide();
    if (r.hideDropdown) dropdown?.hide();
    if (r.dismissSidebar) this.deps.ui.dismissSidebar();
    if (r.toggleSuggestions) this.deps.ui.toggleSuggestions();
  }

  noteCommandSubmitted(): void {
    if (this.connected && !this.secretInputActive && !this.deps.tracker.isSuggestionSuppressed) {
      this.deps.onCommandSubmitted?.();
    }
  }

  /**
   * Clipboard paste after the gate's decision. `text` is the plain content
   * mirrored into the shadow buffer; `wire` is what goes to the SSH channel,
   * which carries bracketed-paste framing when the remote enabled it. A secret
   * prompt still forwards without buffering.
   */
  paste(text: string, wire: string = text): void {
    this.deps.send(wire);
    if (!this.secretInputActive) {
      this.shadowBuffer.appendText(text);
      if (this.cursorMoved) this.unEchoedInput += text;
    }
  }

  /** Line-editing keys (arrows etc.) made the buffer untrustworthy. */
  markCursorMoved(): void {
    this.cursorMoved = true;
    this.outputSinceCursorMove = false;
  }

  /**
   * Drop a scheduled query. Accepting closes the widgets, so a timer armed by
   * the keystroke before the accept must not reopen them against the retained
   * line before the user types again.
   */
  private cancelPendingQuery(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  /**
   * The accepted completion is now on the remote line, so the shadow buffer
   * keeps it. No query fires here: the suggestion widgets are closing, and the
   * next keystroke re-queries against the whole line (so a token typed after an
   * accept is still matched inside the accepted command).
   */
  private keepAcceptedLine(text: string): void {
    this.shadowBuffer.setContentQuietly(this.shadowBuffer.content + text);
    this.cursorMoved = false;
    this.unEchoedInput = "";
    this.outputSinceCursorMove = false;
  }

  /** Reset the shadow buffer and trust state (Enter/Ctrl+C/prompt). */
  private reset(): void {
    this.shadowBuffer.reset();
    this.cursorMoved = false;
    this.unEchoedInput = "";
    this.outputSinceCursorMove = false;
  }

  // â”€â”€â”€ Output handling â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  /**
   * Output-phase suggestion logic: echo re-sync when the shadow buffer is
   * untrustworthy, prompt learning on trusted EOL state, and the
   * receivingOutput burst timer with its 300ms re-trigger.
   */
  onOutput(text: string): void {
    const tracker = this.deps.tracker;
    tracker.feed(text);
    if (this.cursorMoved) this.outputSinceCursorMove = true;

    if (!this.receivingOutput && !tracker.isPassthrough && !tracker.isSuggestionSuppressed) {
      if (this.cursorMoved) {
        // Reconcile on every chunk but leave the flag set: a chunk may be only
        // the `\r` of a repaint, where the line is momentarily empty and the
        // buffer would be wiped. onStreamSettled clears the flag once the whole
        // burst has landed.
        const echoed = tracker.contentAfter(tracker.lastPrompt, this.shadowBuffer.content);
        if (echoed !== null) {
          this.consumeEchoedInput(echoed);
          this.shadowBuffer.setContent(echoed + this.unEchoedInput);
        }
      } else {
        // Trusted EOL state (buffer reliable) â€” learn the prompt prefix
        // from line = prompt + buffer for platforms without prompt
        // patterns (bash).
        tracker.learnPrompt(this.shadowBuffer.content);
      }
    }

    // Only suppress ghost text for real output (command results), not for
    // keystroke echoes. Newline is the reliable signal: echoes never contain
    // one, command output virtually always does. A byte-count heuristic
    // flickered on devices that echo with ANSI cursor codes.
    if (text.includes("\n")) {
      this.receivingOutput = true;
      this.deps.ghost()?.hide();
      this.deps.dropdown()?.hide();
    }
    // Every chunk while receiving keeps the window open: a repaint's tail can
    // trail its newline by more than the window, and settling there would
    // reconcile against a half-landed line.
    if (this.receivingOutput) {
      if (this.outputTimer) clearTimeout(this.outputTimer);
      this.outputTimer = setTimeout(() => {
        this.receivingOutput = false;
        // A repaint that arrived as a burst (it contains a newline) settles
        // here, after the output window, not on the idle tick it skipped.
        this.onStreamSettled();
        // Re-trigger suggestions if shadow buffer has content (e.g. after
        // paste echo). The debounce timer re-checks staleness against the
        // live buffer.
        if (this.shadowBuffer.content) {
          this.debounceSuggestionQuery(this.shadowBuffer.content);
        }
      }, 300);
    }
  }

  /**
   * The tracker went quiet for the full idle window: a repaint that arrived
   * split across output chunks has fully landed, so the untrusted shadow
   * buffer can be re-synced from the echo it now shows. Doing this on the
   * quiet edge rather than on the first chunk keeps chunking invisible — a
   * one-byte schedule hands `onOutput` a lone `\r`, whose empty line would
   * reconcile the buffer to nothing.
   */
  private onStreamSettled(): void {
    const tracker = this.deps.tracker;
    // A quiet tick armed before the last line-editing key still sees the
    // pre-edit echo: trusting it would make the repaint land on a trusted
    // buffer and skip its reconcile. Wait for output that postdates the key.
    if (!this.outputSinceCursorMove) return;
    if (!this.cursorMoved || this.receivingOutput || tracker.isPassthrough
      || tracker.isSuggestionSuppressed) return;
    const echoed = tracker.contentAfter(tracker.lastPrompt, this.shadowBuffer.content);
    if (echoed === null) return;
    this.consumeEchoedInput(echoed);
    // Local input the echo has not shown yet is not a repaint artefact — keep
    // it appended and stay untrusted until the echo catches up, otherwise the
    // reconcile would drop keystrokes typed while the repaint was landing.
    if (this.unEchoedInput) {
      this.shadowBuffer.setContent(echoed + this.unEchoedInput);
      return;
    }
    const unchanged = echoed === this.shadowBuffer.content;
    this.shadowBuffer.setContent(echoed);
    this.cursorMoved = false;
    this.outputSinceCursorMove = false;
    // An unchanged line means the arrow key edited nothing, so bring
    // suggestions back; a changed one means an edit is in flight and the next
    // keystroke triggers the query.
    if (unchanged && echoed) this.debounceSuggestionQuery(echoed);
  }

  /**
   * Drop the leading chars of the un-echoed input that `echoed` now shows.
   *
   * The echo prints typed chars in order, so a caught-up prefix appears as a
   * suffix of the echo-derived content. Matching greedily (a char at a time)
   * handles a partially echoed burst: `show` + typed `xy` landing as `showx`
   * leaves `y` pending rather than re-appending both.
   */
  private consumeEchoedInput(echoed: string): void {
    let matched = 0;
    while (
      matched < this.unEchoedInput.length
      && echoed.endsWith(this.unEchoedInput.slice(0, matched + 1))
    ) {
      matched++;
    }
    if (matched > 0) this.unEchoedInput = this.unEchoedInput.slice(matched);
  }

  /** Prompt detected - reset shadow buffer, suppress output flag. */
  onPromptDetected(): void {
    this.secretInputActive = false;
    this.interactiveSuppressed = false;
    this.reset();
    this.receivingOutput = false;
    this.deps.tracker.reset();
    // A fresh prompt always wants a visible cursor (DECTCEM desync guard)
    this.deps.ghost()?.hide();
  }

  /** Secret prompt detected — clear any command text and suppress suggestions. */
  onSecretPromptDetected(): void {
    this.secretInputActive = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.outputTimer) {
      clearTimeout(this.outputTimer);
      this.outputTimer = null;
    }
    this.reset();
    this.receivingOutput = false;
    this.deps.ghost()?.hide();
    this.deps.dropdown()?.hide();
    this.deps.sidebar.placeholder();
  }

  /**
   * Re-evaluate the tracker's interactive state after xterm parsed output (a
   * pager footer rendered, the alternate buffer switched, or the slow
   * passthrough armed). Every query already gates on the live flag; this hides
   * the three surfaces once on the rising edge.
   */
  onSuppressionStateChanged(): void {
    const suppressed = this.deps.tracker.isSuggestionSuppressed;
    if (suppressed === this.interactiveSuppressed) return;
    this.interactiveSuppressed = suppressed;
    if (!suppressed) return;
    this.cancelPendingQuery();
    this.deps.ghost()?.hide();
    this.deps.dropdown()?.hide();
    this.deps.sidebar.placeholder();
  }

  /**
   * Escape hatch for a wrong detection: drop interactive suppression and
   * re-query the current line. The shadow buffer is deliberately kept, so a
   * false positive does not discard what the user has typed.
   */
  resumeSuggestions(): void {
    this.deps.tracker.clearInteractiveSuppression();
    this.interactiveSuppressed = false;
    this.refresh();
  }

  // â”€â”€â”€ Query pipeline â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  /** Toolbar toggle re-query — either suggestion mode needs it. */
  refresh(): void {
    if (this.secretInputActive) return;
    if (this.deps.tracker.isSuggestionSuppressed) return;
    if (!this.suggestionsEnabled && !this.ghostTextEnabled) return;
    // Same trust gate as the debounce: a line-editing key leaves the buffer
    // describing a cursor we have not seen echoed, so a ghost painted now would
    // anchor to the wrong cell and Tab would accept from there.
    if (this.shadowBuffer.content && !this.receivingOutput && !this.cursorMoved && this.connected) {
      this.showSuggestions(this.shadowBuffer.content);
    }
  }

  private debounceSuggestionQuery(text: string) {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.secretInputActive || !text || this.receivingOutput || this.cursorMoved || !this.connected
      || this.deps.tracker.isSuggestionSuppressed
      || text.length > MAX_SHADOW_LEN) {
      this.deps.ghost()?.hide();
      if (this.deps.dropdown()?.isVisible()) {
        this.deps.dropdown()?.updateResults([]);
      }
      this.deps.sidebar.placeholder();
      return;
    }
    this.debounceTimer = setTimeout(() => {
      // Staleness check: if the buffer changed since scheduling, re-debounce
      // with the current content instead of rendering a stale result.
      const current = this.shadowBuffer.content;
      if (current !== text) {
        log.debug(
          LogTag.Suggest,
          `stale query dropped (scheduled length=${text.length}, current length=${current.length})`,
        );
        this.debounceSuggestionQuery(current);
        return;
      }
      this.showSuggestions(text);
    }, 40);
  }

  private showSuggestions(text: string) {
    if (this.secretInputActive) return;
    if (this.deps.tracker.isSuggestionSuppressed) return;
    // The mirror can hold previous lines after a multi-line paste; suggestions
    // describe only the remote's current line, so query the text after the
    // last line break and give the same string to the ghost and the dropdown.
    const line = currentLine(text);
    const results = this.engine.query(line);

    if (results.length === 0) {
      this.deps.ghost()?.hide();
      if (this.deps.dropdown()?.isVisible()) {
        this.deps.dropdown()?.updateResults([]);
      }
      this.deps.sidebar.placeholder();
      return;
    }

    // Show ghost text for top match
    const top = results[0];
    this.applyTopMatch(top, line, results.length - 1);

    // Auto-show dropdown when enabled; keep in sync while open
    const dd = this.deps.dropdown();
    if (this.suggestionsEnabled && dd) {
      const reports = this.selectionReportSeq;
      if (dd.isVisible()) {
        dd.updateResults(results, line);
      } else {
        this.openDropdown(results);
      }
      // The report above already rebuilt the ghost when the row changed; when
      // it did not, the new input still needs a fresh payload for that row.
      if (this.selectionReportSeq === reports) this.syncDropdownToGhostText();
      // The open list reports its own highlighted command (open, re-query,
      // arrow move, hover), so do not race it with the top match here.
    } else {
      if (dd?.isVisible()) dd.hide();
      // No list to follow: ghost-only mode keeps the top match as the subject.
      this.deps.sidebar.detail(top.command);
    }
  }

  /**
   * Dropdown selection report (open, re-query, arrow move, hover). The panel
   * mirrors the highlighted row; choice mode reports its parent command. The
   * ghost preview follows the same row, so a hovered row shows what Tab sends.
   */
  onDropdownSelectionChange(command: Command): void {
    if (this.secretInputActive) return;
    this.selectionReportSeq++;
    this.deps.sidebar.detail(command);
    this.syncDropdownToGhostText();
  }

  /**
   * Build ghost text for the top result. Token-aware commands render the
   * next expected token (Phase 3); legacy commands and name-prefix matches
   * render the name remainder.
   */
  private applyTopMatch(top: SuggestionResult, input: string, extraMatchCount: number) {
    this.showGhost(this.ghostPayloadForTop(top, input), extraMatchCount, input);
  }

  /**
   * The one path that paints inline ghost text. Every suggestion mode funnels
   * through here, so the independent preference cannot be bypassed by a new
   * caller.
   */
  private showGhost(payload: GhostPayload | null, extraMatchCount: number, input?: string) {
    if (!this.ghostTextEnabled || !payload) {
      this.deps.ghost()?.hide();
      return;
    }
    this.deps.ghost()?.showPayload(payload, extraMatchCount, input);
  }

  /**
   * Build a ghost payload for the top result. Token match â†’ token payload;
   * name/alias match â†’ text remainder (legacy).
   */
  private ghostPayloadForTop(top: SuggestionResult, input: string): GhostPayload | null {
    if (top.matchType === "token" && top.tokenMatch) {
      const payload = ghostPayloadFor(top.tokenMatch, top.command);
      if (payload) return payload;
      // Token match with no renderable payload (e.g. past all tokens) â€” fall
      // back to name remainder so something is still shown.
    }
    // Prefix results matched the stripped remainder, not the full input â€”
    // derive the remainder against the input minus the prefix word.
    const effInput = top.prefix && input.toLowerCase().startsWith(top.prefix + " ")
      ? this.engine.effectiveInputAfterPrefix(input, top.prefix)
      : input;
    const target = top.matchType === "alias" ? top.matchedText : top.command.name;
    const remainder = this.remainderFor(target, effInput);
    return remainder ? { kind: "text", text: remainder } : null;
  }

  /** Name remainder: what's left of the command name after the typed input. */
  remainderFor(commandName: string, input: string): string | null {
    if (!input) return commandName;
    const lowerInput = input.toLowerCase();
    const lowerCmd = commandName.toLowerCase();
    if (lowerCmd.startsWith(lowerInput)) {
      const remainder = commandName.substring(input.length);
      return remainder || null;
    }
    return null;
  }

  /** Re-render ghost from the current dropdown selection. */
  syncDropdownToGhostText(): void {
    if (this.secretInputActive) return;
    const dd = this.deps.dropdown();
    const selected = dd?.getSelected();
    if (!selected) return;
    const line = currentLine(this.shadowBuffer.content);
    // In choice mode the dropdown hands back a ready-made payload for the
    // selected option; rebuilding from the top command would ghost a
    // different option, so Tab would send something the preview never showed.
    const payload = dd?.getSelectedPayload();
    if (payload) {
      // The preview is deferred like the top match: this choice remainder has
      // no correct cell until the echo of the keystroke that produced it lands.
      this.showGhost(payload, 0, line);
      return;
    }
    this.applyTopMatch(selected, line, 0);
  }

  /**
   * Accept the dropdown's current selection. Token-aware: the dropdown
   * provides the ghost payload to send; for legacy matches we send the name
   * remainder.
   */
  acceptDropdownSelection(): void {
    if (this.secretInputActive) return;
    const dd = this.deps.dropdown();
    const selected = dd?.getSelected();
    if (!selected) return;
    const payload = dd?.getSelectedPayload()
      ?? this.ghostPayloadForTop(selected, currentLine(this.shadowBuffer.content));
    this.acceptFromDropdown(selected.command, payload);
    dd?.hide();
  }

  /**
   * Dropdown accept-callback body (shared by all dropdown instances):
   * send the ghost remainder (current token completion), not the full
   * command name. Phase 3 token-aware.
   */
  acceptFromDropdown(cmd: Command, payload: GhostPayload | null): void {
    if (this.secretInputActive) return;
    // Also cancelled when the row inserts nothing: the accept still closes the
    // widgets, and no pending query may reopen them.
    this.cancelPendingQuery();
    const text = payload
      ? ghostPayloadAcceptText(payload)
      : this.legacyRemainder(cmd, currentLine(this.shadowBuffer.content));
    if (text) {
      this.deps.send(text);
      this.keepAcceptedLine(text);
    }
    this.deps.ghost()?.hide();
  }

  /**
   * Remainder for a command with no token payload, trying its aliases too.
   * Stop at the first name or alias the input is a prefix of, so an exact
   * match returns null instead of falling through to a longer one. Trim for
   * the prefix test (as matchInput does) but keep the original input for the
   * remainder, so a trailing space yields nothing instead of appending words.
   */
  private legacyRemainder(cmd: Command, input: string): string | null {
    const lowerInput = input.trim().toLowerCase();
    if (cmd.name.toLowerCase().startsWith(lowerInput)) {
      return this.remainderFor(cmd.name, input);
    }
    for (const alias of cmd.aliases) {
      if (alias.toLowerCase().startsWith(lowerInput)) {
        return this.remainderFor(alias, input);
      }
    }
    return null;
  }

  private openDropdown(results: SuggestionResult[]) {
    // show() reports the selected row, which rebuilds the ghost via
    // onDropdownSelectionChange().
    this.deps.dropdown()?.show(results, currentLine(this.shadowBuffer.content));
  }

  dispose(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.outputTimer) clearTimeout(this.outputTimer);
    this.deps.tracker.setSettledListener(null);
    this.deps.tracker.setSuppressionListener(null);
  }
}
