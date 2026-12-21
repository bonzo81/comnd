import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { SuggestionController } from "./suggestion-controller";
import { confirmPasteText } from "./paste-confirm-dialog";
import { framePaste } from "./paste-gate";
import { LineTracker } from "./line-tracker";
import { GhostText } from "./ghost-text";
import { Dropdown } from "./dropdown";
import type { SuggestionResult } from "./suggestion-engine";
import type { Command, CommandToken, PlatformIndex } from "./tauri-api";
import { resetSinks, setLogLevel, setSinks, type LogRecord } from "./logger";
import { command, createTerminalFake } from "../../tests/harness";

const cmd = (name: string, mode = "bash"): Command =>
  command(name, { description: "", mode });

const cleanups: Array<() => void> = [];

function makeController(opts: {
  suggestionsToggleByte?: () => string | null;
  terminal?: Terminal;
} = {}) {
  const sent: string[] = [];
  const inputAtSend: string[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const ghost = new GhostText(opts.terminal ?? createTerminalFake().terminal, container);
  let c!: SuggestionController;
  const dropdown = new Dropdown(
    container,
    (command, payload) => c.acceptFromDropdown(command, payload),
    // Mirrors the terminal view: the panel follows the highlighted row.
    { onSelectionChange: (command) => c.onDropdownSelectionChange(command) },
  );
  const detail = vi.fn();
  const submitted = vi.fn();
  const placeholder = vi.fn();
  const ui = {
    isSidebarOpen: vi.fn(() => false),
    dismissSidebar: vi.fn(),
    toggleSuggestions: vi.fn(),
  };
  const tracker = new LineTracker(
    () => {},
    () => c?.onPromptDetected(),
    () => c?.onSecretPromptDetected(),
  );
  const sendSpy = vi.fn((d: string) => {
    sent.push(d);
    inputAtSend.push(c.input);
  });
  c = new SuggestionController({
    send: sendSpy,
    tracker,
    ghost: () => ghost,
    dropdown: () => dropdown,
    sidebar: { detail, placeholder },
    onCommandSubmitted: submitted,
    ui,
    // Only pass the dep when a test provides it — an absent dep must keep
    // the historical "\x00" default (plan 058 phase 4).
    ...(opts.suggestionsToggleByte ? { suggestionsToggleByte: opts.suggestionsToggleByte } : {}),
  });
  c.setConnected(true);
  cleanups.push(() => {
    c.dispose();
    ghost.destroy();
    dropdown.destroy();
    container.remove();
  });
  return { c, tracker, ghost, dropdown, sent, sendSpy, inputAtSend, detail, submitted, placeholder, ui, container };
}

type Ctx = ReturnType<typeof makeController>;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  document.querySelectorAll("body > .modal-backdrop").forEach((el) => el.remove());
  vi.useRealTimers();
});

function ghostText(container: HTMLElement): string | null {
  const el = container.querySelector(".ghost-text");
  if (!el || (el as HTMLElement).style.display === "none") return null;
  return el.textContent;
}

function type(ctx: Ctx, text: string) {
  for (const ch of text) ctx.c.keyIn(ch);
}

describe("command event observations", () => {
  it("observes a genuine submission without changing bytes sent to SSH", () => {
    const ctx = makeController();
    type(ctx, "show version");
    ctx.c.keyIn("\r");
    expect(ctx.submitted).toHaveBeenCalledOnce();
    expect(ctx.sent.join("")).toBe("show version\r");
  });

  it("does not observe blank input or secret responses", () => {
    const ctx = makeController();
    ctx.c.keyIn("\r");
    expect(ctx.submitted).not.toHaveBeenCalled();
    ctx.c.onSecretPromptDetected();
    type(ctx, "hidden response");
    ctx.c.keyIn("\r");
    expect(ctx.submitted).not.toHaveBeenCalled();
    expect(ctx.sent.join("")).toContain("hidden response\r");
  });
});

/**
 * A terminal whose buffer reports the cursor row, so the ghost's echo check has
 * a screen to compare the typed input against. The shared fake reports no line
 * and would therefore never defer.
 */
function screenTerminal(initialLine = "") {
  const buffer = {
    cursorX: initialLine.length,
    cursorY: 0,
    baseY: 0,
    line: initialLine,
    getLine(row: number) {
      if (row !== buffer.baseY + buffer.cursorY) return undefined;
      return {
        translateToString(_trimRight = false, startCol = 0, endCol = buffer.line.length) {
          return buffer.line.slice(startCol, endCol);
        },
        isWrapped: false,
      };
    },
  };
  const listeners: Array<() => void> = [];
  const terminal = {
    buffer: {
      get active() {
        return buffer;
      },
    },
    rows: 10,
    cols: 80,
    options: {},
    write: vi.fn(),
    onWriteParsed: (listener: () => void) => {
      listeners.push(listener);
      return { dispose: () => listeners.splice(listeners.indexOf(listener), 1) };
    },
  } as unknown as Terminal;
  return {
    terminal,
    buffer,
    parseOutput: () => {
      for (const listener of [...listeners]) listener();
    },
  };
}

describe("SuggestionController — ghost echo hold", () => {
  const curl = command("curl", {
    mode: "bash",
    tokens: [
      { lit: "curl" },
      { choice: ["-O", "-L"], optional: true, repeatable: true },
    ],
  });

  it("holds the controller's ghost until the typed input is echoed", () => {
    const screen = screenTerminal("user@host:~$ curl");
    const ctx = makeController({ terminal: screen.terminal });
    ctx.c.loadCommands([curl], "linux-bash", null);
    ctx.c.setMode("bash");

    type(ctx, "curl ");
    vi.advanceTimersByTime(50);

    // The space has not been echoed yet. Painting now would put the prediction
    // in the cell the echo is about to write, which is the overlap this guards.
    // Dropping the input at the showPayload call site makes this assertion fail.
    expect(ctx.ghost.isShowing()).toBe(false);

    screen.buffer.line += " ";
    screen.buffer.cursorX += 1;
    screen.parseOutput();

    expect(ctx.ghost.isShowing()).toBe(true);
    expect(ghostText(ctx.container)).toBe("-O");
  });
});

describe("SuggestionController — query pipeline", () => {
  it("typing shows ghost for name match after debounce", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.buffer.appendAll("show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");
  });

  it("no match hides ghost and shows placeholder", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.buffer.appendAll("zzz");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBeNull();
    expect(ctx.placeholder).toHaveBeenCalled();
  });

  it("stale query re-debounces with current content", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.buffer.appendAll("show i");
    ctx.c.buffer.appendAll("nter");
    vi.advanceTimersByTime(100);
    expect(ghostText(ctx.container)).toBe("faces");
  });

  it("stale-query logs never contain shadow-buffer text", () => {
    const ctx = makeController();
    const records: LogRecord[] = [];
    setLogLevel("debug");
    setSinks([(record) => records.push(record)]);

    // Ordinary buffer changes cancel the prior callback. Let it run here to
    // exercise the defensive staleness branch without changing production behavior.
    const clearTimeout = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => {});
    const secret = "typed-secret-value";
    try {
      ctx.c.buffer.setContent(secret);
      ctx.c.buffer.setContent(`${secret}x`);
      vi.advanceTimersByTime(40);

      expect(records.some((record) => record.msg.startsWith("stale query dropped"))).toBe(true);
      expect(records.every((record) => !record.msg.includes(secret) && !record.args.includes(secret))).toBe(true);
    } finally {
      clearTimeout.mockRestore();
      resetSinks();
    }
  });

  it("openDropdown shows and re-syncs ghost from selection", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    ctx.c.buffer.appendAll("show ");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(true);
    expect(ghostText(ctx.container)).not.toBeNull();
  });

  it("suggestions disabled keeps dropdown hidden", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(false);
    ctx.c.buffer.appendAll("show ");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(false);
  });

  it("not connected suppresses suggestions", () => {
    const ctx = makeController();
    ctx.c.setConnected(false);
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setSuggestionsEnabled(true);
    ctx.c.setMode("bash");
    ctx.c.buffer.appendAll("show ");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(false);
  });
});

describe("SuggestionController — accept paths", () => {
  it("remainderFor returns name remainder", () => {
    const ctx = makeController();
    expect(ctx.c.remainderFor("show interfaces", "show inter")).toBe("faces");
    expect(ctx.c.remainderFor("show interfaces", "")).toBe("show interfaces");
    expect(ctx.c.remainderFor("show interfaces", "xyz")).toBeNull();
  });

  it("acceptFromDropdown sends the remainder and keeps the accepted line", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.buffer.appendAll("show inter");
    ctx.c.acceptFromDropdown(cmd("show interfaces"), null);
    expect(ctx.sent).toEqual(["faces"]);
    expect(ctx.c.input).toBe("show interfaces");
  });

  it("ghosts and accepts the matched alias remainder, not the positive name", () => {
    const ctx = makeController();
    const detect = command("errdisable detect cause", {
      description: "",
      mode: "global-config",
      aliases: ["no errdisable detect cause"],
    });
    ctx.c.loadCommands([detect], "cisco-iosxe", null);
    ctx.c.setMode("global-config");
    type(ctx, "no errdisable det");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("ect cause");
    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("ect cause");
    expect(ctx.c.input).toBe("no errdisable detect cause");
  });

  it("clicking a dropdown alias row with no payload still inserts the alias remainder", () => {
    const ctx = makeController();
    const detect = command("errdisable detect cause", {
      description: "",
      mode: "global-config",
      aliases: ["no errdisable detect cause"],
    });
    ctx.c.loadCommands([detect], "cisco-iosxe", null);
    ctx.c.setMode("global-config");
    ctx.c.buffer.appendAll("no errdisable det");
    ctx.c.acceptFromDropdown(detect, null);
    expect(ctx.sent).toEqual(["ect cause"]);
    expect(ctx.c.input).toBe("no errdisable detect cause");
  });

  it("does not append a longer alias when the input already matches the name", () => {
    const ctx = makeController();
    const show = command("show", {
      description: "",
      mode: "exec",
      aliases: ["show version"],
    });
    ctx.c.loadCommands([show], "cisco-iosxe", null);
    ctx.c.setMode("exec");
    ctx.c.buffer.appendAll("show");
    ctx.c.acceptFromDropdown(show, null);
    expect(ctx.sent).toEqual([]);
  });

  it("does not append an alias suffix when the exact alias ends with a space", () => {
    const ctx = makeController();
    const writeMemory = command("write memory", {
      description: "",
      mode: "exec",
      aliases: ["wr", "wr mem"],
    });
    ctx.c.loadCommands([writeMemory], "cisco-iosxe", null);
    ctx.c.setMode("exec");
    ctx.c.buffer.appendAll("wr ");
    ctx.c.acceptFromDropdown(writeMemory, null);
    expect(ctx.sent).toEqual([]);
  });

  it("acceptFromDropdown sends payload text when provided", () => {
    const ctx = makeController();
    ctx.c.acceptFromDropdown(cmd("x"), { kind: "text", text: "tok" });
    expect(ctx.sent).toEqual(["tok"]);
    expect(ctx.c.input).toBe("tok");
  });

  it("accepting cancels a pending query so the list cannot reopen", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "sh");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(true);

    // Re-type the prefix so a query is pending when the accept lands.
    ctx.c.keyIn("\x7f");
    ctx.c.keyIn("h");
    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("ow interfaces");
    expect(ctx.dropdown.isVisible()).toBe(false);

    // The pending timer must not fire against the retained line and reopen it.
    vi.advanceTimersByTime(100);
    expect(ctx.dropdown.isVisible()).toBe(false);
    expect(ghostText(ctx.container)).toBeNull();

    // The next Enter therefore submits instead of accepting again.
    ctx.c.keyIn("\r");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("\r");
  });

  it("keeps the accepted line so the next token is matched inside that command", () => {
    const ctx = makeController();
    const ip: Command = {
      ...cmd("ip"),
      tokens: [{ lit: "ip" }, { choice: ["addr", "route", "link"] }] as CommandToken[],
    };
    ctx.c.loadCommands([ip], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);

    type(ctx, "i");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\r");
    // The completion is on the remote line and in the shadow buffer.
    expect(ctx.sent[ctx.sent.length - 1]).toBe("p");
    expect(ctx.c.input).toBe("ip");

    type(ctx, " r");
    vi.advanceTimersByTime(50);
    expect(ctx.c.input).toBe("ip r");
    // Inside `ip`, so the token preview is `route` rather than a fresh
    // command-name search over the whole KB.
    expect(ghostText(ctx.container)).toBe("oute");
  });
});

describe("SuggestionController — output handling", () => {
  it("receivingOutput burst suppresses queries, re-triggers after 300ms", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    ctx.c.buffer.appendAll("show ");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(true);

    ctx.c.onOutput("command output\nline2\n");
    expect(ctx.dropdown.isVisible()).toBe(false);

    ctx.c.buffer.appendAll("i");
    vi.advanceTimersByTime(100);
    expect(ctx.dropdown.isVisible()).toBe(false);

    vi.advanceTimersByTime(250);
    expect(ctx.dropdown.isVisible()).toBe(true);
  });

  it("echo re-sync rebuilds buffer after cursor move (learned prompt)", () => {
    const ctx = makeController();
    ctx.c.setMode("bash");
    ctx.c.buffer.appendAll("ls");
    ctx.c.onOutput("user@host:~$ ls");
    expect(ctx.c.input).toBe("ls");
    ctx.c.markCursorMoved();
    ctx.c.onOutput("\ruser@host:~$ ls -l");
    expect(ctx.c.input).toBe("ls -l");
  });

  it("output window follows the last chunk, not the last newline", () => {
    const ctx = makeController();
    ctx.c.setMode("bash");
    ctx.c.buffer.appendAll("show");
    ctx.c.onOutput("lab$ show");
    // An arrow key invalidates the buffer; the repaint's tail then trails its
    // newline by more than the 300ms window.
    ctx.c.markCursorMoved();
    ctx.c.onOutput("\r\nlab$ sh");
    vi.advanceTimersByTime(150);
    ctx.c.onOutput("o");
    vi.advanceTimersByTime(160);
    ctx.c.onOutput("w");
    vi.advanceTimersByTime(300);
    expect(ctx.c.input).toBe("show");
  });

  it("a repaint that outlives the output window settles on the whole line", () => {
    const ctx = makeController();
    ctx.c.setMode("bash");
    ctx.c.buffer.appendAll("show");
    ctx.c.onOutput("lab$ show");
    ctx.c.markCursorMoved();
    // The repaint opens the 300ms window, then lands two chunks late — the
    // deadline from the first chunk passes while the line is still arriving.
    ctx.c.onOutput("\r\nlab$ sh");
    vi.advanceTimersByTime(250);
    ctx.c.onOutput("o");
    vi.advanceTimersByTime(100);
    // Mid-burst the buffer holds the reconcile from the first chunk; the
    // point is that the closed deadline did not trust or wipe it.
    expect(ctx.c.input).toBe("sh");
    ctx.c.onOutput("w");
    vi.advanceTimersByTime(300);
    expect(ctx.c.input).toBe("show");
  });

  it("settlement ignores a quiet tick armed before the line-editing key", () => {
    const ctx = makeController();
    ctx.c.setMode("bash");
    ctx.c.buffer.appendAll("show ip");
    // The echo arms the idle tick while the buffer is still trusted.
    ctx.c.onOutput("lab$ show ip");
    expect(ctx.c.input).toBe("show ip");
    vi.advanceTimersByTime(150);
    // Ctrl+W goes to the remote, which repaints a shorter line later.
    ctx.c.markCursorMoved();
    vi.advanceTimersByTime(60);
    ctx.c.onOutput("\rlab$ show ");
    vi.advanceTimersByTime(300);
    // Trusting the earlier echo would have left the buffer on the long line.
    expect(ctx.c.input).toBe("show ");
  });

  it("settlement keeps input typed while the repaint is landing", () => {
    const ctx = makeController();
    ctx.c.setMode("bash");
    ctx.c.buffer.appendAll("show");
    ctx.c.onOutput("lab$ show");
    // Arrow key, then a repaint that arrives without a newline.
    ctx.c.markCursorMoved();
    ctx.c.onOutput("\rlab$ show");
    vi.advanceTimersByTime(100);
    // Typed ahead of its echo: settling here must not drop the keystroke.
    type(ctx, "x");
    expect(ctx.c.input).toBe("showx");
    vi.advanceTimersByTime(100);
    expect(ctx.c.input).toBe("showx");
    // The echo catches up, so the next settle trusts the buffer again.
    ctx.c.onOutput("x");
    vi.advanceTimersByTime(200);
    expect(ctx.c.input).toBe("showx");
  });

  it("passthrough suppresses echo re-sync", () => {
    const ctx = makeController();
    ctx.tracker.loadPatterns({ enable: "Router#" }, "user");
    ctx.c.setMode("enable");
    ctx.c.buffer.appendAll("show");
    ctx.c.markCursorMoved();
    ctx.c.onOutput("top screen\nuptime line\n");
    vi.advanceTimersByTime(2000);
    expect(ctx.tracker.isPassthrough).toBe(true);
    ctx.c.onOutput("Router# show int");
    expect(ctx.c.input).toBe("show");
  });

  it("onPromptDetected resets state", () => {
    const ctx = makeController();
    ctx.c.buffer.appendAll("old");
    ctx.c.markCursorMoved();
    ctx.c.onOutput("out\n");
    ctx.c.onPromptDetected();
    expect(ctx.c.input).toBe("");
    expect(ctx.c.isReceivingOutput).toBe(false);
  });

  it("forwards secret input without buffering or showing suggestions, then resumes at the next prompt", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.tracker.loadPatterns({}, "shell", ["\\[sudo\\] [Pp]assword for [^:]+:\\s*"]);

    ctx.c.buffer.appendAll("show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");

    ctx.c.onOutput("[sudo] Password for alice:");
    expect(ctx.c.input).toBe("");
    expect(ghostText(ctx.container)).toBeNull();
    expect(ctx.dropdown.isVisible()).toBe(false);

    ctx.c.keyIn("s");
    ctx.c.paste("ecret");
    ctx.c.refresh();
    vi.advanceTimersByTime(50);
    expect(ctx.sent).toEqual(["s", "ecret"]);
    expect(ctx.c.input).toBe("");
    expect(ghostText(ctx.container)).toBeNull();

    ctx.c.keyIn("\r");
    ctx.c.onOutput("\r\nalice@host:~$ ");
    vi.advanceTimersByTime(300);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ctx.c.input).toBe("show inter");
    expect(ghostText(ctx.container)).toBe("faces");
  });

  it("recovers through changed bracketed Bash prompts and consecutive secret exchanges", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.tracker.loadPatterns({}, "shell", ["[Pp]assword:\\s*"]);

    // Learn the user's original custom prompt from a trusted command echo.
    ctx.c.buffer.appendAll("sudo -i");
    ctx.c.onOutput("[alice@host ~]$ sudo -i");
    ctx.c.keyIn("\r");

    // The first password must be suppressed before the idle timer elapses.
    ctx.c.onOutput("\r\nPassword:");
    ctx.c.keyIn("s");
    expect(ctx.c.input).toBe("");
    ctx.c.keyIn("\r");
    ctx.c.onOutput("\r\n[root@host ~]# ");
    vi.advanceTimersByTime(300);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");

    // The second round still suppresses and the unchanged bracketed root
    // prompt resumes suggestions after the controller resets tracker state.
    ctx.c.keyIn("\r");
    ctx.c.onOutput("\r\nPassword:");
    ctx.c.keyIn("x");
    expect(ctx.c.input).toBe("");
    ctx.c.keyIn("\r");
    ctx.c.onOutput("\r\n[root@host ~]# ");
    vi.advanceTimersByTime(300);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ctx.c.input).toBe("show inter");
    expect(ghostText(ctx.container)).toBe("faces");
  });
});

describe("SuggestionController — keyIn routing", () => {
  it("disconnected input is ignored", () => {
    const ctx = makeController();
    ctx.c.setConnected(false);
    ctx.c.keyIn("a");
    expect(ctx.sent).toEqual([]);
    expect(ctx.c.input).toBe("");
  });

  it("printable char appends to the shadow buffer and sends", () => {
    const ctx = makeController();
    ctx.c.keyIn("z");
    expect(ctx.sent).toEqual(["z"]);
    expect(ctx.c.input).toBe("z");
  });

  it("multi-char paste appends printable chars once", () => {
    const ctx = makeController();
    ctx.c.keyIn("abc");
    expect(ctx.sent).toEqual(["abc"]);
    expect(ctx.c.input).toBe("abc");
  });

  it("paste containing controls appends only printable chars", () => {
    const ctx = makeController();
    ctx.c.keyIn("a\x01b");
    expect(ctx.sent).toEqual(["a\x01b"]);
    expect(ctx.c.input).toBe("ab");
  });

  it("a modal Send forwards the edited text and mirrors it exactly into the shadow buffer", () => {
    const ctx = makeController();
    const clipboard = "show run\nshow version\n";
    const edited = "show run\nno show version\n";
    confirmPasteText({ text: clipboard, onSend: (text) => ctx.c.paste(text) });
    const overlay = document.querySelector<HTMLDivElement>("body > .modal-backdrop")!;
    const area = overlay.querySelector<HTMLTextAreaElement>(".paste-confirm-text")!;
    expect(area.value).toBe(clipboard);
    area.value = edited;
    overlay.querySelector<HTMLButtonElement>(".paste-confirm-send")!.click();
    expect(ctx.sendSpy).toHaveBeenCalledWith(edited);
    expect(ctx.c.input).toBe(edited);
  });

  it("sends bracketed-paste wire text while mirroring only the plain text", () => {
    const ctx = makeController();
    const text = "show version\n";
    const wire = `\x1b[200~${text}\x1b[201~`;
    ctx.c.paste(text, wire);
    expect(ctx.sendSpy).toHaveBeenCalledWith(wire);
    expect(ctx.c.input).toBe(text);
  });

  it("frames a secret-prompt paste and still skips the shadow buffer", () => {
    const ctx = makeController();
    ctx.c.onSecretPromptDetected();
    const text = "test-secret\n";
    const wire = framePaste(text, true);
    ctx.c.paste(text, wire);
    expect(ctx.sendSpy).toHaveBeenCalledWith(wire);
    expect(ctx.c.input).toBe("");
  });

  it("suggests only for the text after the last line break", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.buffer.appendText("show ip\nshow inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");
  });

  it("dropdown accept uses the current line after a multi-line mirror", () => {
    const ctx = makeController();
    ctx.c.setSuggestionsEnabled(true);
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.buffer.appendText("show ip\nshow inter");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(true);
    expect(ghostText(ctx.container)).toBe("faces");
    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("faces");
    expect(ctx.c.input).toBe("show ip\nshow interfaces");
  });

  it("unrecognized control forwards without buffer mutation", () => {
    const ctx = makeController();
    ctx.c.keyIn("\x02");
    expect(ctx.sent).toEqual(["\x02"]);
    expect(ctx.c.input).toBe("");
  });

  it("Tab accepts ghost remainder and keeps the accepted line", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");
    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("faces");
    expect(ctx.c.input).toBe("show interfaces");
    expect(ghostText(ctx.container)).toBeNull();
  });

  it("Tab with dropdown visible accepts the selection", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(true);
    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("interfaces");
    expect(ctx.c.input).toBe("show interfaces");
    expect(ctx.dropdown.isVisible()).toBe(false);
    expect(ghostText(ctx.container)).toBeNull();
  });

  it("Tab prefers the dropdown over the ghost when both are visible", () => {
    const ctx = makeController();
    ctx.c.buffer.appendAll("show ");
    ctx.ghost.showPayload({ kind: "text", text: "ghost-remainder" }, 0);
    ctx.dropdown.show(
      [{ command: cmd("show ip route"), matchType: "name", score: 0, matchedText: "show ip route" } as SuggestionResult],
      "show",
    );
    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("ip route");
    expect(ctx.c.input).toBe("show ip route");
    expect(ctx.dropdown.isVisible()).toBe(false);
    expect(ghostText(ctx.container)).toBeNull();
  });

  it("Tab with no suggestion passes through and resets", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "zzz");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("\t");
    expect(ctx.c.input).toBe("");
  });

  it("Escape closes the dropdown without sending", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    const before = ctx.sent.length;
    ctx.c.keyIn("\x1b");
    expect(ctx.sent.length).toBe(before);
    expect(ctx.dropdown.isVisible()).toBe(false);
  });

  it("Escape dismisses the sidebar when no dropdown is open", () => {
    const ctx = makeController();
    ctx.ui.isSidebarOpen.mockReturnValue(true);
    const before = ctx.sent.length;
    ctx.c.keyIn("\x1b");
    expect(ctx.sent.length).toBe(before);
    expect(ctx.ui.dismissSidebar).toHaveBeenCalled();
  });

  it("Escape hides the ghost and forwards when nothing else is open", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    const before = ctx.sent.length;
    ctx.c.keyIn("\x1b");
    expect(ctx.sent.length).toBe(before + 1);
    expect(ctx.sent[ctx.sent.length - 1]).toBe("\x1b");
    expect(ghostText(ctx.container)).toBeNull();
    expect(ctx.c.input).toBe("show inter");
  });

  it("Escape forwards when nothing is open", () => {
    const ctx = makeController();
    ctx.c.keyIn("\x1b");
    expect(ctx.sent).toEqual(["\x1b"]);
  });

  it("Escape prefers the dropdown over the sidebar", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    ctx.ui.isSidebarOpen.mockReturnValue(true);
    const before = ctx.sent.length;
    ctx.c.keyIn("\x1b");
    expect(ctx.sent.length).toBe(before);
    expect(ctx.dropdown.isVisible()).toBe(false);
    expect(ctx.ui.dismissSidebar).not.toHaveBeenCalled();
  });

  it("Ctrl+Space toggles suggestions without sending", () => {
    const ctx = makeController();
    const before = ctx.sent.length;
    ctx.c.keyIn("\x00");
    expect(ctx.sent.length).toBe(before);
    expect(ctx.ui.toggleSuggestions).toHaveBeenCalled();
  });

  it("custom toggle byte via the dep claims the new byte and frees \x00", () => {
    // toggle-suggestions rebound to Ctrl+O (registry supplies \x0F)
    const ctx = makeController({ suggestionsToggleByte: () => "\x0F" });
    const before = ctx.sent.length;
    ctx.c.keyIn("\x0F");
    expect(ctx.sent.length).toBe(before); // claimed by the toggle, not sent
    expect(ctx.ui.toggleSuggestions).toHaveBeenCalledTimes(1);
    // The old byte is no longer claimed — it passes through to the remote.
    ctx.c.keyIn("\x00");
    expect(ctx.sent).toContain("\x00");
    expect(ctx.ui.toggleSuggestions).toHaveBeenCalledTimes(1);
  });

  it("null toggle byte (inert override) — \x00 passes through, nothing toggles", () => {
    // Hand-edited config: rebound to a combo with no control byte
    const ctx = makeController({ suggestionsToggleByte: () => null });
    const before = ctx.sent.length;
    ctx.c.keyIn("\x00");
    expect(ctx.sent.length).toBe(before + 1);
    expect(ctx.sent[ctx.sent.length - 1]).toBe("\x00");
    expect(ctx.ui.toggleSuggestions).not.toHaveBeenCalled();
  });
});

describe("SuggestionController — keyIn dropdown navigation and line editing", () => {
  it("arrow keys move the dropdown selection and rebuild ghost", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("interfaces");
    ctx.c.keyIn("\x1b[B");
    expect(ghostText(ctx.container)).toBe("ip route");
    ctx.c.keyIn("\x1b[A");
    expect(ghostText(ctx.container)).toBe("interfaces");
  });

  it("Tab accepts the moved dropdown selection", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\x1b[B");
    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("ip route");
    expect(ctx.c.input).toBe("show ip route");
    expect(ctx.dropdown.isVisible()).toBe(false);
  });

  it("arrow up with no dropdown resets and hides ghost", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\x1b[A");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("\x1b[A");
    expect(ctx.c.input).toBe("");
    expect(ghostText(ctx.container)).toBeNull();
  });

  it("arrow down with no dropdown resets and hides ghost", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\x1b[B");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("\x1b[B");
    expect(ctx.c.input).toBe("");
    expect(ghostText(ctx.container)).toBeNull();
  });

  const ALT_KEYS: Array<[string, string]> = [
    ["alt-right-1", "\x1b[1;3C"],
    ["alt-right-2", "\x1b\x1b[C"],
    ["alt-right-3", "\x1b\x1b[1;3C"],
  ];

  it.each(ALT_KEYS)("Alt+right %s accepts the next word of the ghost remainder", (_label, seq) => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces brief")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn(seq);
    expect(ctx.sent[ctx.sent.length - 1]).toBe("faces ");
    expect(ctx.c.input).toBe("show interfaces ");
    expect(ctx.ghost.getCurrentRemainder()).toBe("brief");
  });

  it.each(ALT_KEYS)("Alt+right %s forwards raw when no ghost is showing", (_label, seq) => {
    const ctx = makeController();
    ctx.c.keyIn(seq);
    expect(ctx.sent).toEqual([seq]);
    expect(ctx.c.input).toBe("");
  });

  it("Enter commits the line and resets", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\r");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("\r");
    expect(ctx.c.input).toBe("");
    expect(ghostText(ctx.container)).toBeNull();
  });

  it("Enter accepts the highlighted dropdown row without submitting", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(true);
    ctx.c.keyIn("\x1b[B");

    ctx.c.keyIn("\r");

    // The completion lands and no carriage return reaches the send seam.
    expect(ctx.sent).not.toContain("\r");
    expect(ctx.sent.join("")).toBe("show ip route");
    expect(ctx.c.input).toBe("show ip route");
    expect(ctx.dropdown.isVisible()).toBe(false);
    expect(ghostText(ctx.container)).toBeNull();

    // The next Enter submits the accepted line normally.
    ctx.c.keyIn("\r");
    expect(ctx.sent.filter((seq) => seq === "\r")).toHaveLength(1);
    expect(ctx.sent[ctx.sent.length - 1]).toBe("\r");
    expect(ctx.c.input).toBe("");
  });

  it("Enter accepts the dropdown row with ghost text off", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    ctx.c.setGhostTextEnabled(false);
    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(true);

    ctx.c.keyIn("\r");

    expect(ctx.sent).not.toContain("\r");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("interfaces");
    expect(ctx.dropdown.isVisible()).toBe(false);
    expect(ctx.c.input).toBe("show interfaces");
  });

  it("Ctrl+C aborts the line and resets", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\x03");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("\x03");
    expect(ctx.c.input).toBe("");
    expect(ghostText(ctx.container)).toBeNull();
  });

  const BACKSPACE_KEYS: Array<[string, string]> = [
    ["delete", "\x7f"],
    ["backspace", "\b"],
  ];

  it.each(BACKSPACE_KEYS)("backspace %s edits the shadow buffer", (_label, key) => {
    const ctx = makeController();
    type(ctx, "ab");
    ctx.c.keyIn(key);
    expect(ctx.c.input).toBe("a");
  });

  const LINE_EDIT_KEYS: Array<[string, string]> = [
    ["left", "\x1b[D"],
    ["right", "\x1b[C"],
    ["home", "\x1b[H"],
    ["end", "\x1b[F"],
    ["delete", "\x1b[1~"],
    ["insert", "\x1b[4~"],
    ["ctrl-u", "\x15"],
    ["ctrl-w", "\x17"],
    ["ctrl-d", "\x04"],
  ];

  it.each(LINE_EDIT_KEYS)("line-editing %s suppresses suggestions until re-sync", (_label, seq) => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");
    ctx.c.keyIn(seq);
    type(ctx, "f");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBeNull();
  });

  it("line-editing hides the open dropdown", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(true);
    ctx.c.keyIn("\x1b[D");
    expect(ctx.dropdown.isVisible()).toBe(false);
  });
});

describe("SuggestionController — choice mode", () => {
  const systemctl = (): Command => ({
    ...cmd("systemctl"),
    tokens: [
      { lit: "systemctl" },
      {
        choice: ["status", "start", "stop"],
        descriptions: { status: "Show unit status", start: "Start a unit", stop: "Stop a unit" },
      },
    ] as CommandToken[],
  });

  it("ghost preview follows the selected choice row and Tab sends its remainder", () => {
    const ctx = makeController();
    ctx.c.loadCommands([systemctl()], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);

    type(ctx, "systemctl ");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("status");

    type(ctx, "sta");
    vi.advanceTimersByTime(50);
    // Selected row is still "status", so the preview must show its remainder.
    expect(ghostText(ctx.container)).toBe("tus");

    ctx.c.keyIn("\x1b[B");
    expect(ghostText(ctx.container)).toBe("rt");

    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("rt");
    expect(ctx.dropdown.isVisible()).toBe(false);
  });

  it("Tab sends the compatible word's remainder for a one-letter token (`ip r`)", () => {
    const ctx = makeController();
    ctx.c.loadCommands([{
      ...cmd("ip"),
      tokens: [{ lit: "ip" }, { choice: ["addr", "route", "link", "neigh"] }] as CommandToken[],
    }], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);

    type(ctx, "ip r");
    vi.advanceTimersByTime(50);
    // "addr" is ruled out by the typed "r"; the row that can finish the word
    // is "route", and Tab must send what the preview showed.
    expect(ghostText(ctx.container)).toBe("oute");

    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("oute");
  });
});

describe("SuggestionController — panel follows the highlighted suggestion", () => {
  const lastDetail = (ctx: Ctx): Command => {
    const calls = ctx.detail.mock.calls;
    return calls[calls.length - 1][0] as Command;
  };

  it("moves the sidebar detail to the second result on ↓ and back on ↑", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);

    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    const first = lastDetail(ctx);
    expect(first).toBeDefined();

    ctx.c.keyIn("\x1b[B");
    const second = lastDetail(ctx);
    expect(second.name).not.toBe(first.name);

    ctx.c.keyIn("\x1b[A");
    expect(lastDetail(ctx)).toBe(first);
  });

  it("keeps the panel on the selected row when more is typed", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);

    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\x1b[B");

    type(ctx, "i");
    vi.advanceTimersByTime(50);

    // Both matches survive, so the selection stays on row 1 — and the panel
    // must not snap back to the top match.
    const selectedRow = ctx.container.querySelector<HTMLElement>(".suggestion-item.selected");
    expect(selectedRow?.dataset.index).toBe("1");
    expect(lastDetail(ctx)).toBe(ctx.dropdown.getSelected()?.command);
  });

  it("keeps the parent command as the detail while choice rows highlight", () => {
    const ctx = makeController();
    ctx.c.loadCommands([{
      ...cmd("systemctl"),
      tokens: [
        { lit: "systemctl" },
        { choice: ["status", "start", "stop"] },
      ] as CommandToken[],
    }], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);

    type(ctx, "systemctl ");
    vi.advanceTimersByTime(50);
    ctx.detail.mockClear();

    ctx.c.keyIn("\x1b[B");
    ctx.c.keyIn("\x1b[B");

    expect(ctx.detail.mock.calls.length).toBeGreaterThan(0);
    expect(ctx.detail.mock.calls.every((call) => (call[0] as Command).name === "systemctl")).toBe(true);
    const selected = ctx.container.querySelectorAll(".choice-row.selected");
    expect(selected).toHaveLength(1);
    expect((selected[0] as HTMLElement).dataset.index).toBe("2");
  });

  it("moves the ghost preview to the hovered row, so Tab sends what it shows", () => {
    const ctx = makeController();
    ctx.c.loadCommands([{
      ...cmd("systemctl"),
      tokens: [
        { lit: "systemctl" },
        { choice: ["status", "start", "stop"] },
      ] as CommandToken[],
    }], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);

    type(ctx, "systemctl ");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("status");

    const stop = ctx.container.querySelector<HTMLElement>('.choice-row[data-index="2"]')!;
    stop.dispatchEvent(new MouseEvent("mouseenter"));

    expect(ghostText(ctx.container)).toBe("stop");
    ctx.c.keyIn("\t");
    expect(ctx.sent[ctx.sent.length - 1]).toBe("stop");
  });

  it("keeps the last highlighted detail after the dropdown closes", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);

    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\x1b[B");
    const second = lastDetail(ctx);
    ctx.placeholder.mockClear();

    ctx.c.keyIn("\x1b");

    expect(ctx.dropdown.isVisible()).toBe(false);
    expect(lastDetail(ctx)).toBe(second);
    expect(ctx.placeholder).not.toHaveBeenCalled();
  });
});

describe("SuggestionController — order-of-application pins", () => {
  // Enter with no dropdown open is the submit path; with one open it accepts
  // (covered above), so this pin drives the submit ordering without a list.
  it("Enter sends before shadow reset and hides widgets after reset", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ctx.dropdown.isVisible()).toBe(false);
    expect(ghostText(ctx.container)).not.toBeNull();

    const inputAtGhostHide: string[] = [];
    const inputAtDropdownHide: string[] = [];
    const originalGhostHide = ctx.ghost.hide.bind(ctx.ghost);
    const originalDropdownHide = ctx.dropdown.hide.bind(ctx.dropdown);
    const ghostHide = vi.spyOn(ctx.ghost, "hide");
    const dropdownHide = vi.spyOn(ctx.dropdown, "hide");
    ghostHide.mockImplementation(() => {
      inputAtGhostHide.push(ctx.c.input);
      originalGhostHide();
    });
    dropdownHide.mockImplementation(() => {
      inputAtDropdownHide.push(ctx.c.input);
      originalDropdownHide();
    });

    ctx.sendSpy.mockClear();
    ghostHide.mockClear();
    dropdownHide.mockClear();
    ctx.c.keyIn("\r");

    expect(ctx.sendSpy).toHaveBeenCalledTimes(1);
    expect(ctx.sendSpy).toHaveBeenCalledWith("\r");
    expect(ctx.inputAtSend[ctx.inputAtSend.length - 1]).toBe("show inter");
    expect(inputAtGhostHide.length).toBeGreaterThan(0);
    expect(inputAtGhostHide.every((v) => v === "")).toBe(true);
    expect(inputAtDropdownHide.length).toBeGreaterThan(0);
    expect(inputAtDropdownHide.every((v) => v === "")).toBe(true);
    expect(ctx.sendSpy.mock.invocationCallOrder![0]).toBeLessThan(ghostHide.mock.invocationCallOrder![0]);
    expect(ghostHide.mock.invocationCallOrder![0]).toBeLessThan(dropdownHide.mock.invocationCallOrder![0]);

    ghostHide.mockRestore();
    dropdownHide.mockRestore();
  });
});

describe("SuggestionController — prefix commands", () => {
  const linuxIndex = {
    id: "linux-bash",
    name: "Linux",
    description: "",
    reference_url: "",
    versions: [],
    prompt_patterns: {},
    default_mode: "shell",
    prefix_commands: { sudo: { unlocks: ["shell"], skip_flag_value: ["-u"] } },
  } as unknown as PlatformIndex;

  const systemctl: Command = command("systemctl restart", {
    syntax: "systemctl restart <unit>",
    description: "",
    mode: "shell",
    tokens: [{ lit: "systemctl restart" }, { var: "unit", type: "free" }],
  });

  /** Legacy (no `tokens`) command — exercises the name-remainder path. */
  const legacySystemctl: Command = {
    ...systemctl,
    name: "systemctl",
    syntax: "systemctl <unit>",
    tokens: undefined,
  };

  function withPrefix(command: Command) {
    const ctx = makeController();
    ctx.c.setPlatformIndex(linuxIndex);
    ctx.c.loadCommands([command], "linux-bash", null);
    ctx.c.setMode("shell");
    // Keep the dropdown out of the way so Tab uses the ghost remaining.
    ctx.c.setSuggestionsEnabled(false);
    return ctx;
  }

  it("ghosts the inner remainder for `sudo system` without re-including `sudo `", () => {
    const ctx = withPrefix(systemctl);

    type(ctx, "sudo system");
    vi.advanceTimersByTime(50);

    expect(ghostText(ctx.container)).toBe("ctl");
    expect(ghostText(ctx.container)).not.toContain("sudo");
  });

  it("derives the ghost from the stripped input for a legacy prefix match", () => {
    const ctx = withPrefix(legacySystemctl);

    type(ctx, "sudo system");
    vi.advanceTimersByTime(50);

    expect(ghostText(ctx.container)).toBe("ctl");
  });

  it("Tab accepts only the inner remainder", () => {
    const ctx = withPrefix(systemctl);

    type(ctx, "sudo system");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\t");

    expect(ctx.sent[ctx.sent.length - 1]).toBe("ctl");
    expect(ctx.c.input).toBe("sudo systemctl");
  });

  it("Tab keeps the typed `tmsh ` prefix and sends only the inner remainder", () => {
    const ctx = makeController();
    const f5Index = {
      id: "f5-tmos",
      name: "F5 BIG-IP TMOS",
      description: "",
      reference_url: "",
      versions: [],
      prompt_patterns: { tmsh: "tmsh", bash: "bash" },
      default_mode: "tmsh",
      prefix_commands: { tmsh: { unlocks: ["tmsh"] } },
    } as unknown as PlatformIndex;
    const listVirtual: Command = command("list ltm virtual", {
      description: "",
      mode: "tmsh",
      tokens: [{ lit: "list ltm virtual" }, { var: "name", type: "free", optional: true }],
    });
    ctx.c.setPlatformIndex(f5Index);
    ctx.c.loadCommands([listVirtual], "f5-tmos", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(false);

    type(ctx, "tmsh list ltm vir");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("tual");

    ctx.c.keyIn("\t");
    // Only the completion is sent: `tmsh list ltm vir` is already on the
    // remote line, so the typed prefix is retained (issue #284). The accepted
    // line stays in the shadow buffer so the next token still matches inside
    // it (issue #289).
    expect(ctx.sent[ctx.sent.length - 1]).toBe("tual");
    expect(ctx.c.input).toBe("tmsh list ltm virtual");
  });
});

describe("SuggestionController — inline ghost text preference", () => {
  function setup(ghostText: boolean) {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces"), cmd("show ip route")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setGhostTextEnabled(ghostText);
    return ctx;
  }

  it("draws no ghost text while typing when disabled", () => {
    const ctx = setup(false);
    ctx.c.setSuggestionsEnabled(false);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);

    expect(ghostText(ctx.container)).toBeNull();
  });

  it("keeps the dropdown preview ghost-free while moving the selection", () => {
    const ctx = setup(false);
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show ");
    vi.advanceTimersByTime(50);

    expect(ctx.dropdown.isVisible()).toBe(true);
    expect(ghostText(ctx.container)).toBeNull();

    ctx.c.keyIn("\x1b[B");
    expect(ctx.dropdown.getSelected()?.command.name).toBe("show ip route");
    expect(ghostText(ctx.container)).toBeNull();
  });

  it("still accepts the highlighted dropdown row with Tab", () => {
    const ctx = setup(false);
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show ");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\x1b[B");
    ctx.c.keyIn("\t");

    expect(ctx.sent[ctx.sent.length - 1]).toBe("ip route");
    expect(ctx.c.input).toBe("show ip route");
    expect(ctx.dropdown.isVisible()).toBe(false);
  });

  it("passes Tab through when no dropdown is shown", () => {
    const ctx = setup(false);
    ctx.c.setSuggestionsEnabled(false);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\t");

    expect(ctx.sent[ctx.sent.length - 1]).toBe("\t");
    expect(ctx.c.input).toBe("");
  });

  it("passes Alt+Right through when no ghost is showing", () => {
    const ctx = setup(false);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    ctx.c.keyIn("\x1b[1;3C");

    expect(ctx.sent[ctx.sent.length - 1]).toBe("\x1b[1;3C");
  });

  it("hides a visible ghost the moment it is disabled", () => {
    const ctx = setup(true);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");

    ctx.c.setGhostTextEnabled(false);
    expect(ghostText(ctx.container)).toBeNull();
  });

  it("re-queries without retyping when re-enabled", () => {
    const ctx = setup(false);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBeNull();

    ctx.c.setGhostTextEnabled(true);
    ctx.c.refresh();
    expect(ghostText(ctx.container)).toBe("faces");
  });

  it("refresh re-queries with only ghost text enabled", () => {
    const ctx = setup(true);
    ctx.c.setSuggestionsEnabled(false);
    ctx.c.buffer.appendAll("show inter");

    expect(ctx.ghost.isShowing()).toBe(false); // no debounce has fired
    ctx.c.refresh();
    expect(ghostText(ctx.container)).toBe("faces");
    expect(ctx.dropdown.isVisible()).toBe(false);
  });

  it("refresh refuses a buffer the echo has not trusted yet", () => {
    const ctx = setup(false);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    // A line-editing key leaves the shadow buffer describing a cursor we have
    // not seen echoed; painting here would anchor the ghost to the wrong cell.
    ctx.c.keyIn("\x1b[D");

    ctx.c.setGhostTextEnabled(true);
    ctx.c.refresh();

    expect(ctx.ghost.isShowing()).toBe(false);
  });
});
describe("SuggestionController — interactive suppression", () => {
  it("hides ghost, dropdown and sidebar entries on the rising edge", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");
    expect(ctx.dropdown.isVisible()).toBe(true);
    expect(ctx.detail).toHaveBeenCalled();

    ctx.tracker.notePagerFooter();
    ctx.c.onSuppressionStateChanged();

    expect(ghostText(ctx.container)).toBeNull();
    expect(ctx.dropdown.isVisible()).toBe(false);
    expect(ctx.placeholder).toHaveBeenCalled();
  });

  it("Space still reaches the remote exactly once and opens nothing", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show inter");
    ctx.tracker.notePagerFooter();
    ctx.c.onSuppressionStateChanged();
    const before = ctx.sent.length;

    ctx.c.keyIn(" ");
    vi.advanceTimersByTime(50);

    expect(ctx.sent.slice(before)).toEqual([" "]);
    expect(ghostText(ctx.container)).toBeNull();
    expect(ctx.dropdown.isVisible()).toBe(false);
  });

  it("Enter still submits once when a hidden dropdown would otherwise accept", () => {
    const ctx = makeController();
    ctx.c.setSuggestionsEnabled(true);
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    ctx.tracker.notePagerFooter();
    ctx.c.onSuppressionStateChanged();
    const before = ctx.sent.length;

    ctx.c.keyIn("\r");

    expect(ctx.sent.slice(before)).toEqual(["\r"]);
    expect(ctx.c.input).toBe("");
    expect(ctx.submitted).not.toHaveBeenCalled();
  });

  it("drops a query scheduled before the footer rendered", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    // The 40 ms debounce has not fired yet when the footer lands.
    ctx.tracker.notePagerFooter();
    ctx.c.onSuppressionStateChanged();
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBeNull();
  });

  it("resumeSuggestions clears the gate and re-queries the kept buffer", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    type(ctx, "show inter");
    ctx.tracker.notePagerFooter();
    ctx.c.onSuppressionStateChanged();
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBeNull();

    ctx.c.resumeSuggestions();
    expect(ghostText(ctx.container)).toBe("faces");
  });

  it("full-screen entry suppresses typing; leave resets and suggestions return", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");

    ctx.tracker.setFullScreenActive(true);
    ctx.c.onSuppressionStateChanged();
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBeNull();

    // Leave resets the buffer through onPromptDetected; the next line suggests.
    ctx.tracker.setFullScreenActive(false);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");
  });

  it("hides the surfaces when the 2 s passthrough arms without new output", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");
    ctx.tracker.loadPatterns({ enable: "Router#" }, "user");
    ctx.c.setSuggestionsEnabled(true);
    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");

    ctx.c.onOutput("top screen\nuptime line\n");
    // The 300 ms output window closes and re-queries, so the ghost returns.
    vi.advanceTimersByTime(350);
    expect(ghostText(ctx.container)).toBe("faces");

    // The 2 s passthrough arms with no new chunk. The tracker's listener must
    // hide the surfaces; without it they stay until the next output or key.
    vi.advanceTimersByTime(1650);
    expect(ghostText(ctx.container)).toBeNull();
    expect(ctx.dropdown.isVisible()).toBe(false);
    expect(ctx.placeholder).toHaveBeenCalled();
  });

  it("a full-screen exit resets program input after resumeSuggestions", () => {
    const ctx = makeController();
    ctx.c.loadCommands([cmd("show interfaces")], "linux-bash", null);
    ctx.c.setMode("bash");

    ctx.tracker.setFullScreenActive(true);
    type(ctx, "q");
    ctx.c.resumeSuggestions();
    expect(ctx.c.input).toBe("q");

    ctx.tracker.setFullScreenActive(false);
    expect(ctx.c.input).toBe("");

    type(ctx, "show inter");
    vi.advanceTimersByTime(50);
    expect(ghostText(ctx.container)).toBe("faces");
  });

  it("an alternate-buffer exit does not clear secret input", () => {
    const ctx = makeController();
    ctx.tracker.loadPatterns({}, "shell", ["[Pp]assword:\\s*"]);
    ctx.tracker.setFullScreenActive(true);
    ctx.c.onOutput("Password:");
    expect(ctx.c.input).toBe("");

    // The secret prompt was detected before the exit callback; it still owns
    // the next keystrokes.
    ctx.tracker.setFullScreenActive(false);
    ctx.c.keyIn("s");
    expect(ctx.sent).toEqual(["s"]);
    expect(ctx.c.input).toBe("");
  });
});
