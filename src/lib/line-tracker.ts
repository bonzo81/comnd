/**
 * LineTracker — single owner of the reconstructed remote input line.
 *
 * Merges PromptDetector (prompt regex, mode, passthrough) and EchoLineTracker
 * (char-walk line reconstruction, prompt learning) into one char walk and one
 * stripAnsi call per chunk. See docs/plans/plan-line-tracker.md.
 */

import { AnsiStripper } from "./ansi";
import type { PlatformIndex } from "./tauri-api";

/** mode name → regex pattern (from the platform's index.yaml). */
export type PromptPatterns = PlatformIndex["prompt_patterns"];

export class LineTracker {
  private patterns = new Map<string, RegExp>();
  private secretPatterns: RegExp[] = [];
  private currentMode = "";
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private noMatchTimer: ReturnType<typeof setTimeout> | null = null;
  // Interactive-app passthrough: set when no prompt has matched for >2s while
  // data keeps arriving (vi/more/top). Slow fallback for platforms with prompt
  // patterns; suppresses output highlighting and suggestions.
  private passthrough = false;
  // Immediate interactive-program state. `pagerActive` is armed by a rendered
  // pager footer; `fullScreenActive` follows xterm's alternate buffer (see
  // setFullScreenActive). Either suppresses suggestions until a prompt or the
  // manual override clears them.
  private pagerActive = false;
  private fullScreenActive = false;
  // Resume-suggestions escape hatch. The native buffer state stays tracked, so
  // the program's exit still resets program input; the override only stops the
  // current context from suppressing. A new pager/full-screen context clears it.
  private manualOverride = false;
  private secretPromptActive = false;
  /** Text of the last matched prompt (trimmed) — used for echo re-sync. */
  private lastPromptText = "";

  // Holds a CSI/OSC sequence split across output chunks.
  private stripper = new AnsiStripper();
  // Reconstructed line (char walk)
  private line = "";
  // Line content before the last \r/\n — the prompt line when the prompt is
  // echoed with a trailing CRLF (typed echo then lands on a fresh line)
  private lastLineValue = "";
  // Prompt prefix learned from trusted EOL states (line = prompt + buffer).
  // Used when the platform has no prompt patterns (linux-bash ships {}).
  private learnedPrompt = "";

  private onModeChange: (mode: string) => void;
  private onPromptDetected: () => void;
  private onSecretPromptDetected: () => void;
  // Fired after each idle tick's prompt check — the "the remote went quiet"
  // edge that consumers use to re-sync state built from whole-chunk text.
  private onSettled: (() => void) | null = null;
  // Fired when the interactive suppression state changes without an output
  // chunk (the 2 s passthrough timer), so the controller can hide immediately.
  private onSuppressionChange: (() => void) | null = null;

  private static readonly IDLE_MS = 200;
  private static readonly PASSTHROUGH_MS = 2000;

  constructor(
    onModeChange: (mode: string) => void,
    onPromptDetected: () => void,
    onSecretPromptDetected: () => void,
  ) {
    this.onModeChange = onModeChange;
    this.onPromptDetected = onPromptDetected;
    this.onSecretPromptDetected = onSecretPromptDetected;
  }

  /** Load prompt patterns from platform index.yaml */
  loadPatterns(patterns: PromptPatterns, defaultMode: string, secretPromptPatterns: string[] = []) {
    this.patterns.clear();
    for (const [mode, pattern] of Object.entries(patterns)) {
      // A prompt must match the ENTIRE trailing text. Without the end anchor,
      // prompt + typed input (e.g. "Router#sh") re-triggers detection mid-command,
      // resetting the shadow buffer and killing ghost text while the user types.
      this.patterns.set(mode, new RegExp(`^(?:${pattern})$`));
    }
    this.secretPatterns = secretPromptPatterns.map((pattern) => new RegExp(`^(?:${pattern})$`));
    // A platform that defines prompt patterns starts with no confirmed mode:
    // suggestions stay unfiltered until the first prompt matches (ADR-028).
    // default_mode is the platform's only mode, not a guess, so it seeds only
    // a platform that cannot confirm a prompt (linux-bash ships {}).
    this.currentMode = this.patterns.size > 0 ? "" : defaultMode;
    this.secretPromptActive = false;
    this.lastPromptText = "";
    // New session: no interactive program and no stale passthrough window.
    this.resetInteractiveState();
    // New session context — drop the previous session's line state, including
    // any escape sequence the old stream left half-delivered.
    this.reset();
    this.resetStream();
  }

  /**
   * Start a new output stream, discarding escape state the previous one left
   * half-delivered.
   *
   * A connection can drop mid-OSC (`ESC ]0;host` without its terminator) and
   * leave the stripper inside the payload, where it swallows everything up to
   * the next BEL or ST. {@link loadPatterns} clears this, but it is skipped
   * when the platform index fails to load, so callers must also reset here on
   * connect. Ordinary prompt resets keep the state — see {@link reset}.
   */
  resetStream() {
    this.stripper.reset();
    this.resetInteractiveState();
  }

  /**
   * Register a listener for the 200 ms idle tick, called after the prompt
   * check. Output arrives in arbitrary byte slices, so a consumer that
   * reconstructs state from whole-chunk text (the echo re-sync) cannot trust
   * the first chunk that happens to look like a prompt; the idle tick is the
   * first point where every chunk of the burst has been delivered.
   */
  setSettledListener(listener: (() => void) | null) {
    this.onSettled = listener;
  }

  /**
   * Register a listener for interactive-suppression transitions that occur
   * without a fresh output chunk (the 2 s passthrough timer). Consumers that
   * gate on {@link isSuggestionSuppressed} use it to hide surfaces at once.
   */
  setSuppressionListener(listener: (() => void) | null) {
    this.onSuppressionChange = listener;
  }

  private notifySuppressionChange(): void {
    this.onSuppressionChange?.();
  }

  /** Feed SSH output data: one char walk drives both line and prompt state. */
  feed(data: string) {
    const clean = this.stripper.feed(data);
    for (const ch of clean) {
      if (ch === "\n" || ch === "\r") {
        if (this.line) this.lastLineValue = this.line;
        this.line = "";
      } else if (ch === "\b") {
        // Backspace echo deletes a char; the space in the standard `\b \b`
        // triple is the visual overwrite and re-appends below, so the run
        // nets out to one erase per triple.
        this.line = this.line.slice(0, -1);
      } else if (ch >= " ") {
        this.line += ch;
      }
      // Other control bytes (BEL, etc.) ignored
    }

    // Secret prompts must suppress input synchronously. Waiting for the idle
    // window can leave time for the first password characters to be buffered.
    this.matchSecretPrompt(this.line.trim());

    // Reset idle timer
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.checkPrompt();
      this.onSettled?.();
    }, LineTracker.IDLE_MS);

    // Passthrough timer — only arm on real output (contains newline) AND only
    // when prompt patterns exist. Without patterns (e.g. linux-bash has {}),
    // checkPrompt() can never match, so passthrough would flip true and never
    // reset — suppressing all highlighting. Skip the timer entirely in that case.
    if (this.patterns.size > 0 && clean.includes("\n")) {
      if (this.noMatchTimer) clearTimeout(this.noMatchTimer);
      this.noMatchTimer = setTimeout(() => {
        if (!this.passthrough) {
          this.passthrough = true;
          this.notifySuppressionChange();
        }
      }, LineTracker.PASSTHROUGH_MS);
    }
  }

  /** Check if the current line matches a prompt pattern */
  private checkPrompt() {
    const text = this.line.trim();
    if (!text) return;

    if (this.matchSecretPrompt(text)) return;

    for (const [mode, regex] of this.patterns) {
      if (regex.test(text)) {
        // A markerless prompt (the F5 bash prompt with a working directory)
        // has no delimiter before typed input: `[...] config` plus `ls` is
        // `[...] configls`, which the pattern alone cannot tell from a longer
        // directory name. A line that extends the prompt already detected is
        // echoed input or a repaint, not a new prompt — detecting it would
        // reset the shadow buffer and wipe the suggestion mid-type.
        if (this.lastPromptText && text !== this.lastPromptText && text.startsWith(this.lastPromptText)) {
          return;
        }
        this.detectNormalPrompt(text, mode);
        return;
      }
    }

    // Bash has no reliable configured prompt pattern. Two cases use a
    // conventional shell prompt here:
    //  - recovering from a secret prompt (prefer the learned/detected prefix;
    //    if it changed, e.g. sudo -i, accept the conventional shape);
    //  - leaving a pager, which prints the shell prompt again. This is the only
    //    recovery path on a platform with no prompt_patterns (linux-bash ships
    //    {}). A full-screen program is cleared by xterm's buffer event instead:
    //    a prompt-shaped line printed inside the program must not end it.
    if (
      this.patterns.size === 0
      && (this.secretPromptActive || this.pagerActive)
      && this.looksLikeShellPrompt(text)
    ) {
      this.detectNormalPrompt(text, this.currentMode);
    }
  }

  /** A learned/detected prompt, or a conventional standalone shell prompt. */
  private looksLikeShellPrompt(text: string): boolean {
    const knownPrompts = [this.learnedPrompt.trim(), this.lastPromptText.trim()];
    if (knownPrompts.some((prompt) => prompt && text === prompt)) return true;
    return /^[\w.-]+(?:@[\w.-]+)?(?::[^\s#$]*)?[#$]$/.test(text)
      || /^\[[^\]\r\n]+\][#$]$/.test(text);
  }

  private matchSecretPrompt(text: string): boolean {
    if (!text) return false;
    for (const regex of this.secretPatterns) {
      if (regex.test(text)) {
        if (!this.secretPromptActive) {
          this.secretPromptActive = true;
          this.onSecretPromptDetected();
        }
        return true;
      }
    }
    return false;
  }

  private detectNormalPrompt(text: string, mode: string) {
    this.secretPromptActive = false;
    if (mode !== this.currentMode) {
      this.currentMode = mode;
      this.onModeChange(mode);
    }
    // A text prompt proves a pager has ended. The alternate buffer is owned by
    // xterm, so its flag is deliberately not cleared here: a prompt-shaped line
    // can be printed inside a full-screen program, and no buffer-change event
    // would restore suppression. Only the native leave clears it.
    this.pagerActive = false;
    if (!this.fullScreenActive) this.manualOverride = false;
    this.clearPassthrough();
    this.lastPromptText = text;
    this.onPromptDetected();
  }

  private clearPassthrough(): void {
    const was = this.passthrough;
    this.passthrough = false;
    if (this.noMatchTimer) {
      clearTimeout(this.noMatchTimer);
      this.noMatchTimer = null;
    }
    if (was) this.notifySuppressionChange();
  }

  /**
   * Drop every interactive flag for a new session. Separate from
   * {@link clearInteractiveSuppression}: that one is the user's manual
   * override and may leave the native buffer state in place.
   */
  private resetInteractiveState(): void {
    this.pagerActive = false;
    this.fullScreenActive = false;
    this.manualOverride = false;
    if (this.noMatchTimer) {
      clearTimeout(this.noMatchTimer);
      this.noMatchTimer = null;
    }
    this.passthrough = false;
  }

  /**
   * Follow xterm's alternate buffer. The terminal view owns the source of truth
   * (`buffer.active.type`) and pushes every transition here.
   *
   * Entering suppresses suggestions immediately. Leaving is also the
   * "interactive program ended" edge on a platform with no prompt patterns
   * (bash), so it resets the shadow buffer through the normal prompt path:
   * keys typed into the program are not a command.
   */
  setFullScreenActive(active: boolean): void {
    if (active === this.fullScreenActive) return;
    this.fullScreenActive = active;
    if (active) {
      // The program is about to paint its own screen; the current line is no
      // longer meaningful input. A new context also ends any manual override.
      this.pagerActive = false;
      this.manualOverride = false;
      this.line = "";
      this.lastLineValue = "";
      this.clearPassthrough();
      this.notifySuppressionChange();
      return;
    }
    this.pagerActive = false;
    this.manualOverride = false;
    this.clearPassthrough();
    this.notifySuppressionChange();
    // Output buffered before xterm reported the leave can contain a secret
    // prompt. That prompt owns the next keystrokes, so do not clear it here; a
    // later normal prompt runs the usual secret recovery.
    if (this.secretPromptActive) return;
    this.onPromptDetected();
  }

  /** A rendered pager footer was seen — suppress until a prompt returns. */
  notePagerFooter(): void {
    // A footer inside a full-screen program is part of that program; it must
    // not undo a manual override. A fresh pager (no full-screen context) does.
    if (!this.pagerActive && !this.fullScreenActive) this.manualOverride = false;
    if (this.pagerActive) return;
    this.pagerActive = true;
    this.notifySuppressionChange();
  }

  /**
   * Manual override from the resume-suggestions shortcut: stop the current
   * interactive context from suppressing, without resetting the line or shadow
   * buffer. Native state is kept so the program's exit still resets its input.
   */
  clearInteractiveSuppression(): void {
    if (!this.manualOverride) {
      this.manualOverride = true;
      this.notifySuppressionChange();
    }
    this.clearPassthrough();
  }

  /**
   * True while an interactive program owns the terminal: a pager footer is
   * waiting for a key, xterm is on the alternate buffer, or the slow
   * passthrough fallback has armed on a platform with prompt patterns.
   */
  get isSuggestionSuppressed(): boolean {
    if (this.manualOverride) return false;
    return this.pagerActive
      || this.fullScreenActive
      || (this.patterns.size > 0 && this.passthrough);
  }

  /**
   * Current mode: "" until the first prompt matches on a platform with prompt
   * patterns, or the platform's default_mode when it defines none.
   */
  get mode(): string {
    return this.currentMode;
  }

  /** True when no prompt matched for >2s while output kept arriving (vi/more/top). */
  get isPassthrough(): boolean {
    return this.passthrough;
  }

  /** Last matched prompt text (trimmed), "" before the first match. */
  get lastPrompt(): string {
    return this.lastPromptText;
  }

  /** Reconstructed current input line (prompt + typed content). */
  get currentLine(): string {
    return this.line;
  }

  /**
   * Learn the prompt prefix from a trusted state: cursor at EOL, simulated
   * buffer reliable, so the echoed line is exactly prompt + buffer. Only
   * learns when both parts are non-empty (an empty buffer can't separate
   * prompt from junk). Call on echo chunks while cursorMoved is false.
   */
  learnPrompt(expected: string) {
    if (!expected || !this.line) return;
    if (this.line.endsWith(expected) && this.line.length > expected.length) {
      this.learnedPrompt = this.line.substring(0, this.line.length - expected.length);
    }
  }

  /**
   * Current echoed command content, or null when the line can't be
   * reconciled (trust nothing).
   *
   * Prompt priority: detected prompt (Cisco/F5) → learned prompt (bash) →
   * consistency fallback (echo ends with the simulated buffer; also covers
   * backspacing past the prompt start where the prefix can't be stripped).
   */
  contentAfter(prompt: string, expected: string): string | null {
    const p = prompt || this.learnedPrompt;
    if (p) {
      if (this.line.startsWith(p)) {
        // Detected prompts are trimmed — leading whitespace is the prompt
        // separator, never part of the command.
        return this.line.substring(p.length).replace(/^\s+/, "");
      }
      // Prompt echoed with trailing CRLF: the prompt sat on its own line and
      // the typed echo accumulates on a fresh line without the prefix.
      if (this.lastLineValue.startsWith(p)) {
        return this.line.replace(/^\s+/, "");
      }
    }
    if (!expected) return "";
    return this.line.endsWith(expected) ? expected : null;
  }

  /**
   * Drop reconstructed line state (prompt detection state survives).
   *
   * The stripper's pending escape is deliberately kept: a prompt reset can land
   * between two chunks of one escape sequence (`Router#\x1b[3` then `2msh`), and
   * dropping it there would leak the escape tail into the next command line.
   * Escape state is cleared per session by {@link loadPatterns}.
   */
  reset() {
    this.line = "";
    this.lastLineValue = "";
    this.learnedPrompt = "";
  }
}
