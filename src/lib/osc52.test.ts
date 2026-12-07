import { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { consumeOsc52 } from "./osc52";
import { buildTerminalOptions } from "./terminal-options";

const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");

describe("OSC 52 clipboard guard", () => {
  const terminals: Terminal[] = [];

  const openTerminal = (): Terminal => {
    const term = new Terminal(
      buildTerminalOptions({ fontSize: 14, scrollback: 1_000, theme: {} }),
    );
    terminals.push(term);
    consumeOsc52(term);
    return term;
  };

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

  it("drops a remote clipboard write instead of touching the clipboard", async () => {
    const writeText = stubClipboard();
    const term = openTerminal();
    await new Promise<void>((resolve) => term.write("\x1b]52;c;SGVsbG8=\x07", resolve));
    expect(writeText).not.toHaveBeenCalled();
  });

  it("registers a handler that marks the 52 sequence handled", () => {
    const term = new Terminal(
      buildTerminalOptions({ fontSize: 14, scrollback: 1_000, theme: {} }),
    );
    terminals.push(term);
    const register = vi.spyOn(term.parser, "registerOscHandler");
    consumeOsc52(term);

    const handler = register.mock.calls.find(([ident]) => ident === 52)?.[1];
    expect(handler).toBeDefined();
    expect(handler!("c;SGVsbG8=")).toBe(true);
  });
});
