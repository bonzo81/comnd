import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { LineTracker } from "./line-tracker";

function makeTracker() {
  const onModeChange = vi.fn();
  const onPromptDetected = vi.fn();
  const onSecretPromptDetected = vi.fn();
  const t = new LineTracker(onModeChange, onPromptDetected, onSecretPromptDetected);
  return { t, onModeChange, onPromptDetected, onSecretPromptDetected };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("LineTracker — prompt detection", () => {
  it("matches a prompt after the idle window and fires callbacks", () => {
    const { t, onModeChange, onPromptDetected } = makeTracker();
    t.loadPatterns({ enable: "Router#", user: "Router>" }, "user");
    expect(onModeChange).not.toHaveBeenCalled();

    t.feed("Router#");
    vi.advanceTimersByTime(200);

    expect(onModeChange).toHaveBeenCalledWith("enable");
    expect(t.lastPrompt).toBe("Router#");
    expect(onModeChange).toHaveBeenCalledWith("enable");
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("does NOT treat prompt + typed input as a new prompt (real IOS-XE patterns)", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns(
      { "user-exec": "^[\w\\-]+>", "privileged-exec": "^[\w\\-]+#", "global-config": "^[\w\\-]+\\(config\\)#" },
      "privileged-exec",
    );
    t.feed("Router#sh");
    vi.advanceTimersByTime(200);
    expect(onPromptDetected).not.toHaveBeenCalled();
  });

  it("does not fire before the idle gap elapses", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("Router#");
    vi.advanceTimersByTime(100);
    expect(onPromptDetected).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("same-mode prompt repeat does not re-fire the mode callback", () => {
    const { t, onModeChange } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "enable");
    t.feed("Router#");
    vi.advanceTimersByTime(200);
    // Prompt patterns exist, so the tracker starts unconfirmed: the first
    // prompt is the "" → "enable" transition (ADR-028).
    expect(onModeChange).toHaveBeenCalledTimes(1);
    expect(onModeChange).toHaveBeenCalledWith("enable");
    t.feed("Router#");
    vi.advanceTimersByTime(200);
    expect(onModeChange).toHaveBeenCalledTimes(1);
  });

  it("starts unconfirmed when the platform defines prompt patterns", () => {
    const { t } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "privileged-exec");
    expect(t.mode).toBe("");
  });

  it("starts at default_mode when the platform defines no prompt patterns", () => {
    const { t } = makeTracker();
    t.loadPatterns({}, "shell");
    expect(t.mode).toBe("shell");
  });

  it("backspace echo (\\b \\b triples) deletes one char per erase, prompt then matches", () => {
    const { t, onModeChange, onPromptDetected } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("Router#sh");
    t.feed("\b \b\b \b"); // device erases 's' then 'h' (2 × BS SP BS)
    vi.advanceTimersByTime(200);
    expect(onModeChange).toHaveBeenCalledWith("enable");
    expect(t.lastPrompt).toBe("Router#");
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("bare backspaces still delete (no overwrite spaces)", () => {
    const { t } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("Router#sh");
    t.feed("\b\b"); // no overwrite spaces at all
    expect(t.currentLine).toBe("Router#");
  });

  it("Ctrl+W kill (\\b \\b runs) erases a whole word", () => {
    const { t } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("Router# show run");
    t.feed("\b \b\b \b\b \b"); // erase "run"
    t.feed("start");
    expect(t.currentLine).toBe("Router# show start");
  });

  it("\\r repaint replaces the line (history recall)", () => {
    const { t } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("Router# sh");
    t.feed("\rRouter# show running-config");
    expect(t.currentLine).toBe("Router# show running-config");
    expect(t.contentAfter("Router#", "")).toBe("show running-config");
  });

  it("passthrough arms after 2s of newline output without a prompt, clears on match", () => {
    const { t } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("top screen\nuptime line\n");
    expect(t.isPassthrough).toBe(false);
    vi.advanceTimersByTime(2000);
    expect(t.isPassthrough).toBe(true);

    t.feed("Router#");
    vi.advanceTimersByTime(200);
    expect(t.isPassthrough).toBe(false);
  });

  it("passthrough never arms without patterns (bash ships {})", () => {
    const { t } = makeTracker();
    t.loadPatterns({}, "bash");
    t.feed("output\nmore output\n");
    vi.advanceTimersByTime(5000);
    expect(t.isPassthrough).toBe(false);
  });

  it("loadPatterns resets line state from a previous session", () => {
    const { t } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("stale line");
    expect(t.currentLine).toBe("stale line");
    t.loadPatterns({ enable: "Router#" }, "user");
    expect(t.currentLine).toBe("");
  });

  it("detects secret prompts against the full idle line before normal prompts", () => {
    const { t, onModeChange, onPromptDetected, onSecretPromptDetected } = makeTracker();
    t.loadPatterns({ shell: "user@host:~\\$" }, "shell", ["\\[sudo\\] [Pp]assword for [^:]+:\\s*"]);

    t.feed("[sudo] Password for alice:");
    expect(onSecretPromptDetected).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(200);
    expect(onSecretPromptDetected).toHaveBeenCalledTimes(1);
    expect(onPromptDetected).not.toHaveBeenCalled();
    expect(onModeChange).not.toHaveBeenCalled();

    // The regex is full-line anchored by LineTracker, so prompt-like output
    // with trailing text is not classified as a secret prompt.
    t.loadPatterns({}, "shell", ["[Pp]assword:\\s*"]);
    t.feed("Password: incorrect");
    vi.advanceTimersByTime(200);
    expect(onSecretPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("ends secret mode at the learned normal Bash prompt", () => {
    const { t, onPromptDetected, onSecretPromptDetected } = makeTracker();
    t.loadPatterns({}, "shell", ["\\[sudo\\] [Pp]assword for [^:]+:\\s*"]);
    t.feed("alice@host:~$ sudo -v");
    t.learnPrompt("sudo -v");

    t.feed("\r\n[sudo] Password for alice:");
    vi.advanceTimersByTime(200);
    expect(onSecretPromptDetected).toHaveBeenCalledTimes(1);

    t.feed("\r\nalice@host:~$ ");
    vi.advanceTimersByTime(200);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("ends secret mode at a conventional Bash prompt when none was learned", () => {
    const { t, onPromptDetected, onSecretPromptDetected } = makeTracker();
    t.loadPatterns({}, "shell", ["[Pp]assword:\\s*"]);
    t.feed("Password:");
    vi.advanceTimersByTime(200);
    expect(onSecretPromptDetected).toHaveBeenCalledTimes(1);

    t.feed("\r\nuser@host:~$ ");
    vi.advanceTimersByTime(200);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("recovers from changed bracketed Bash prompts on consecutive secret rounds", () => {
    const { t, onPromptDetected, onSecretPromptDetected } = makeTracker();
    t.loadPatterns({}, "shell", ["[Pp]assword:\\s*"]);
    t.feed("Password:");
    expect(onSecretPromptDetected).toHaveBeenCalledTimes(1);

    t.feed("\r\n[root@host ~]# ");
    vi.advanceTimersByTime(200);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);

    t.feed("\r\nPassword:");
    expect(onSecretPromptDetected).toHaveBeenCalledTimes(2);
    t.feed("\r\n[root@host ~]# ");
    vi.advanceTimersByTime(200);
    expect(onPromptDetected).toHaveBeenCalledTimes(2);
  });
});

describe("LineTracker — chunk boundaries (issue #134)", () => {
  it("strips a CSI sequence split across chunks before matching the prompt", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");

    t.feed("\x1b[3"); // chunk 1 ends mid-CSI
    t.feed("2mRouter#"); // chunk 2 completes the escape
    vi.advanceTimersByTime(200);

    expect(t.currentLine).toBe("Router#");
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("one-byte chunks produce the same line and one prompt detection", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");

    for (const ch of "\x1b[32mRouter#") t.feed(ch);
    vi.advanceTimersByTime(200);

    expect(t.currentLine).toBe("Router#");
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("a split OSC sequence leaves no payload text in the reconstructed line", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");

    // Payload deliberately contains the prompt text — it must not leak.
    t.feed("\x1b]0;Router# login banner");
    t.feed("\x07Router#");
    vi.advanceTimersByTime(200);

    expect(t.currentLine).toBe("Router#");
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("a new stream discards an OSC the dropped session left open", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");

    // Connection drops mid-OSC — no BEL or ST ever arrives.
    t.feed("\x1b]0;Router# login banner");

    // Reconnect whose platform-index load failed: loadPatterns is not called.
    t.resetStream();

    t.feed("Router#");
    vi.advanceTimersByTime(200);

    expect(t.currentLine).toBe("Router#");
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("keeps a pending escape when a prompt reset lands between its chunks", () => {
    // SuggestionController.onPromptDetected() calls tracker.reset() while the
    // output stream is still running, so an escape can straddle the reset.
    let t: LineTracker;
    const onPromptDetected = vi.fn(() => t.reset());
    t = new LineTracker(vi.fn(), onPromptDetected, vi.fn());
    t.loadPatterns({ enable: "Router#" }, "user");

    t.feed("Router#\x1b[3"); // prompt line, then the CSI starts
    vi.advanceTimersByTime(200);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);

    t.feed("2msh"); // completes ESC[32m, then the typed command

    expect(t.currentLine).toBe("sh");
  });
});

describe("LineTracker — line reconstruction", () => {
  it("tracks the current line across chunks and newlines", () => {
    const { t } = makeTracker();
    t.feed("Router#sho ");
    t.feed("int");
    expect(t.currentLine).toBe("Router#sho int");
    t.feed("\r\noutput\r\nRouter#");
    expect(t.currentLine).toBe("Router#");
  });

  it("strips ANSI before reconstructing", () => {
    const { t } = makeTracker();
    t.feed("\x1b[32mRouter#\x1b[0m");
    expect(t.currentLine).toBe("Router#");
  });
});

describe("LineTracker — contentAfter / learnPrompt", () => {
  it("strips a detected prompt prefix from the line (trailing space is typed content)", () => {
    const { t } = makeTracker();
    t.feed("Router# show ");
    expect(t.contentAfter("Router#", "show")).toBe("show ");
  });

  it("handles a prompt echoed with trailing CRLF (typed echo on fresh line)", () => {
    const { t } = makeTracker();
    t.feed("Router#\r\nshow ver");
    expect(t.currentLine).toBe("show ver");
    expect(t.contentAfter("Router#", "")).toBe("show ver");
  });

  it("falls back to the learned prompt when no patterns exist (bash)", () => {
    const { t } = makeTracker();
    t.loadPatterns({}, "bash");
    t.feed("user@host:~$ ls "); // trusted EOL state: line = prompt + buffer
    t.learnPrompt("ls ");       // learnedPrompt = "user@host:~$"
    t.feed("-l");               // cursor-moved redraw: line = "user@host:~$ ls -l"
    expect(t.contentAfter("", "ls")).toBe("ls -l");
  });

  it("learned prompt: mid-line backspace reconciles after learning (bash)", () => {
    const { t } = makeTracker();
    t.loadPatterns({}, "bash");
    t.feed("andy@host:~$ ");
    t.feed("sudo apt update");
    t.learnPrompt("sudo apt update");
    t.feed("\b\b\b"); // cursor mid-line: backspaces delete before the cursor
    expect(t.contentAfter("", "sudo apt upd")).toBe("sudo apt upd");
  });

  it("prompt echoed with trailing CRLF: typed echo lands on fresh line, backspace after it works", () => {
    const { t } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("Router# \r\n");
    t.feed("show rn");
    t.feed("\b \b");
    t.feed("u");
    expect(t.contentAfter("Router#", "")).toBe("show ru");
  });

  it("fully cleared line reconciles to empty string", () => {
    const { t } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("Router# sudo");
    t.feed("\b \b\b \b\b \b\b \b"); // erase "sudo" — 4 × BS SP BS
    expect(t.contentAfter("Router#", "")).toBe("");
  });

  it("no patterns: consistency fallback returns expected when echo ends with it", () => {
    const { t } = makeTracker();
    t.loadPatterns({}, "bash");
    t.feed("bash-5.1$ sh");
    expect(t.contentAfter("", "sh")).toBe("sh");
  });

  it("returns null when the prompt doesn't match and line doesn't end with expected", () => {
    const { t } = makeTracker();
    t.feed("Router# show ");
    expect(t.contentAfter("Switch#", "zzz")).toBeNull();
  });

  it("learnPrompt ignores an empty buffer (can't separate prompt from junk)", () => {
    const { t } = makeTracker();
    t.loadPatterns({}, "bash");
    t.feed("user@host:~$ ls ");
    t.learnPrompt(""); // no-op — learnedPrompt stays empty
    // No learned prompt, line doesn't end with expected → null (fallback fails)
    expect(t.contentAfter("", "zzz")).toBeNull();
  });

  it("reset clears line state but keeps prompt detection state", () => {
    const { t, onModeChange } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("Router#sho");
    t.reset();
    expect(t.currentLine).toBe("");
    // Detection state survives reset: the next prompt still fires a mode change.
    t.feed("Router#");
    vi.advanceTimersByTime(200);
    expect(onModeChange).toHaveBeenCalledWith("enable");
  });
});
describe("LineTracker — interactive suppression", () => {
  it("a pager footer suppresses until a prompt, then clears", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    expect(t.isSuggestionSuppressed).toBe(false);

    t.notePagerFooter();
    expect(t.isSuggestionSuppressed).toBe(true);

    t.feed("Router#");
    vi.advanceTimersByTime(200);
    expect(t.isSuggestionSuppressed).toBe(false);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("alternate-buffer entry suppresses and leave clears through the prompt path", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");

    t.setFullScreenActive(true);
    expect(t.isSuggestionSuppressed).toBe(true);
    expect(onPromptDetected).not.toHaveBeenCalled();

    t.setFullScreenActive(false);
    expect(t.isSuggestionSuppressed).toBe(false);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);

    // Repeated reports are not a transition and must not reset again.
    t.setFullScreenActive(false);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("bash clears a pager at the learned prompt on the idle tick", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({}, "shell");
    t.feed("user@host:~$ pager");
    t.learnPrompt("pager");
    t.notePagerFooter();
    expect(t.isSuggestionSuppressed).toBe(true);

    t.feed("\r\nPAGE 2\r\nuser@host:~$ ");
    vi.advanceTimersByTime(200);
    expect(t.isSuggestionSuppressed).toBe(false);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("a text prompt does not clear native full-screen state; the native exit does", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({}, "shell");
    t.feed("user@host:~$ top");
    t.learnPrompt("top");
    t.setFullScreenActive(true);
    expect(t.isSuggestionSuppressed).toBe(true);

    // A prompt-shaped line printed inside the program must not end it: no
    // buffer-change event would restore suppression.
    t.feed("\r\nuser@host:~$ ");
    vi.advanceTimersByTime(200);
    expect(t.isSuggestionSuppressed).toBe(true);
    expect(onPromptDetected).not.toHaveBeenCalled();

    t.setFullScreenActive(false);
    expect(t.isSuggestionSuppressed).toBe(false);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("leaving full screen keeps a secret prompt that arrived before the exit", () => {
    const { t, onPromptDetected, onSecretPromptDetected } = makeTracker();
    t.loadPatterns({}, "shell", ["[Pp]assword:\\s*"]);
    t.setFullScreenActive(true);

    t.feed("Password:");
    expect(onSecretPromptDetected).toHaveBeenCalledTimes(1);

    // The exit must not clear a secret prompt the tracker saw before xterm
    // reported the buffer leave; that prompt owns the next keystrokes.
    t.setFullScreenActive(false);
    expect(onPromptDetected).not.toHaveBeenCalled();

    t.feed("\r\nuser@host:~$ ");
    vi.advanceTimersByTime(200);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
  });

  it("the manual override keeps the line and survives the current pager", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({}, "shell");
    t.feed("user@host:~$ half-typed");
    t.notePagerFooter();
    t.clearInteractiveSuppression();

    expect(t.isSuggestionSuppressed).toBe(false);
    expect(onPromptDetected).not.toHaveBeenCalled();
    expect(t.currentLine).toBe("user@host:~$ half-typed");

    // The next page of the same pager keeps the override...
    t.notePagerFooter();
    expect(t.isSuggestionSuppressed).toBe(false);

    // ...the prompt ends that context, and a new pager re-arms.
    t.feed("\r\nuser@host:~$ ");
    vi.advanceTimersByTime(200);
    expect(t.isSuggestionSuppressed).toBe(false);
    t.notePagerFooter();
    expect(t.isSuggestionSuppressed).toBe(true);
  });

  it("the native exit resets program input even after a manual override", () => {
    const { t, onPromptDetected } = makeTracker();
    t.loadPatterns({}, "shell");
    t.setFullScreenActive(true);
    t.clearInteractiveSuppression();
    expect(t.isSuggestionSuppressed).toBe(false);

    // The override leaves the native state tracked, so the exit still resets
    // the buffer that collected keys typed into the program.
    t.setFullScreenActive(false);
    expect(onPromptDetected).toHaveBeenCalledTimes(1);
    expect(t.isSuggestionSuppressed).toBe(false);
  });

  it("notifies the suppression listener on transitions without output", () => {
    const { t } = makeTracker();
    const seen = vi.fn();
    t.setSuppressionListener(seen);
    t.loadPatterns({ enable: "Router#" }, "user");

    t.notePagerFooter();
    expect(seen).toHaveBeenCalled();
    seen.mockClear();

    t.feed("top screen\nuptime line\n");
    vi.advanceTimersByTime(2000);
    expect(t.isSuggestionSuppressed).toBe(true);
    expect(seen).toHaveBeenCalled();
  });

  it("the 2 s passthrough is part of the gate on pattern platforms only", () => {
    const { t } = makeTracker();
    t.loadPatterns({ enable: "Router#" }, "user");
    t.feed("top screen\nuptime line\n");
    vi.advanceTimersByTime(2000);
    expect(t.isSuggestionSuppressed).toBe(true);
    t.feed("Router#");
    vi.advanceTimersByTime(200);
    expect(t.isSuggestionSuppressed).toBe(false);

    const bash = makeTracker();
    bash.t.loadPatterns({}, "shell");
    bash.t.feed("output\nmore output\n");
    vi.advanceTimersByTime(5000);
    expect(bash.t.isSuggestionSuppressed).toBe(false);
  });
});
