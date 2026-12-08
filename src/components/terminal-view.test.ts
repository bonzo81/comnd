import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalView } from "./terminal-view";
import type { SuggestionController } from "../lib/suggestion-controller";

/**
 * Issue #314 review: the clipboard read is asynchronous, so a secret or auth
 * prompt can end before it resolves. The paste must keep the sink captured at
 * the key press and send nothing once that sink no longer owns the line.
 */
function makeView() {
  const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
  const priv = view as unknown as {
    channel: { state: string; sessionId: number };
    controller: SuggestionController;
    pasteClipboard(): void;
  };
  // A live shell session; the controller decides secret vs command.
  priv.channel = { state: "connected", sessionId: 1 };
  const paste = vi.spyOn(priv.controller, "paste").mockImplementation(() => {});
  return { priv, paste };
}

function stubClipboard() {
  let resolveRead!: (text: string) => void;
  const readText = vi.fn(() => new Promise<string>((resolve) => {
    resolveRead = resolve;
  }));
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { readText },
  });
  return {
    resolve: (text: string) => resolveRead(text),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  document.querySelectorAll("body > .modal-backdrop").forEach((el) => el.remove());
  document.getElementById("toast-container")?.remove();
});

describe("TerminalView paste context", () => {
  it("sends no single-line text when the secret prompt ends during the read", async () => {
    const { priv, paste } = makeView();
    priv.controller.onSecretPromptDetected();
    const clipboard = stubClipboard();

    priv.pasteClipboard();
    // The remote prints a normal prompt while the clipboard read is pending.
    priv.controller.onPromptDetected();
    clipboard.resolve("show run");
    await flush();

    expect(paste).not.toHaveBeenCalled();
    expect(priv.controller.input).toBe("");
  });

  it("sends no multi-line text when the secret prompt ends during the read", async () => {
    const { priv, paste } = makeView();
    priv.controller.onSecretPromptDetected();
    const clipboard = stubClipboard();

    priv.pasteClipboard();
    priv.controller.onPromptDetected();
    clipboard.resolve("show run\nshow version\n");
    await flush();

    // The gate still shows the text; Send must reject the stale context.
    const send = document.querySelector<HTMLButtonElement>(".paste-confirm-send");
    expect(send).not.toBeNull();
    send!.click();

    expect(paste).not.toHaveBeenCalled();
    expect(priv.controller.input).toBe("");
  });
});
