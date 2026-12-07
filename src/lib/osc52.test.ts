import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeOsc52 } from "./osc52";
import { buildTerminalOptions } from "./terminal-options";

const OSC52_WRITE = "\x1b]52;c;SGVsbG8=\x07";
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

describe("OSC 52 clipboard guard", () => {
  const terminals: Terminal[] = [];

  const newTerminal = (): Terminal => {
    const term = new Terminal(
      buildTerminalOptions({ fontSize: 14, scrollback: 1_000, theme: {} }),
    );
    terminals.push(term);
    return term;
  };

  const write = (term: Terminal, data: string): Promise<void> =>
    new Promise((resolve) => term.write(data, resolve));

  const stubClipboard = () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText, readText: vi.fn(async () => "") },
    });
    return writeText;
  };

  afterEach(() => {
    for (const term of terminals.splice(0)) term.dispose();
    if (clipboardDescriptor) {
      Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it("drops a remote clipboard write before an earlier addon handler sees it", async () => {
    const writeText = stubClipboard();
    const term = newTerminal();
    // Stands in for an addon that honours OSC 52: registered before the guard,
    // so it only runs if the guard fails to consume the sequence.
    const sentinel = vi.fn(() => true);
    term.parser.registerOscHandler(52, sentinel);
    consumeOsc52(term);

    await write(term, OSC52_WRITE);

    expect(sentinel).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("would reach that handler without the guard", async () => {
    const term = newTerminal();
    const sentinel = vi.fn(() => true);
    term.parser.registerOscHandler(52, sentinel);

    await write(term, OSC52_WRITE);

    // Proves the first test measures consumption, not xterm's default.
    expect(sentinel).toHaveBeenCalledOnce();
  });

  it("is probed before an earlier handler because xterm runs newest first", async () => {
    const term = newTerminal();
    consumeOsc52(term);
    const later = vi.fn(() => true);
    term.parser.registerOscHandler(52, later);

    await write(term, OSC52_WRITE);

    // Pins the load-path rule: nothing may register OSC 52 after the guard.
    expect(later).toHaveBeenCalledOnce();
  });
});
