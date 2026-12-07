/**
 * Consume OSC 52 clipboard sequence (issue #313).
 *
 * OSC 52 (`ESC ] 52 ; c ; <base64> ST`) asks the terminal that received it to
 * write to the clipboard. Remote output must never be able to do that: a
 * `cat`ed file, a login script or a crafted prompt could otherwise replace the
 * clipboard with text the user did not copy. Returning `true` marks the
 * sequence handled, so xterm neither acts on it nor passes it to a clipboard
 * backend.
 *
 * xterm probes the OSC handlers for one identifier newest-first and stops at
 * the first that returns `true`, so this registration must come after every
 * addon loads, and no addon or feature may register a handler for identifier
 * 52 afterwards. With that ordering the guard is probed first and an addon's
 * handler never sees the sequence.
 *
 * The read/query form is consumed by the same handler. The block is silent by
 * design: a device that probes the clipboard produces nothing the user can act
 * on. Clipboard writes stay limited to user actions (`copySelection` and
 * auto-copy-on-select in `src/components/terminal-view.ts`).
 */

import type { Terminal } from "@xterm/xterm";

export function consumeOsc52(terminal: Pick<Terminal, "parser">): void {
  terminal.parser.registerOscHandler(52, () => true);
}
