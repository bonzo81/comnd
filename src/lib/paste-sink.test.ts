import { describe, expect, it } from "vitest";
import { capturePasteSink, pasteSinkHolds, readClipboardForPaste, type PasteContext } from "./paste-sink";

const command: PasteContext = { connected: true, secret: false, auth: false };
const secret: PasteContext = { connected: true, secret: true, auth: false };
const auth: PasteContext = { connected: false, secret: false, auth: true };
const idle: PasteContext = { connected: false, secret: false, auth: false };

describe("capturePasteSink", () => {
  it("captures the command, secret and auth contexts", () => {
    expect(capturePasteSink(command)).toBe("command");
    expect(capturePasteSink(secret)).toBe("secret");
    expect(capturePasteSink(auth)).toBe("auth");
    expect(capturePasteSink(idle)).toBeNull();
  });
});

describe("pasteSinkHolds", () => {
  it("holds while the same context still owns the line", () => {
    expect(pasteSinkHolds("command", command)).toBe(true);
    expect(pasteSinkHolds("secret", secret)).toBe(true);
    expect(pasteSinkHolds("auth", auth)).toBe(true);
  });

  it("drops a secret sink once the prompt has become a shell prompt", () => {
    // The clipboard read is in flight when the remote prints a normal prompt.
    expect(pasteSinkHolds("secret", command)).toBe(false);
    expect(pasteSinkHolds("secret", idle)).toBe(false);
  });

  it("drops an auth sink once the session connects", () => {
    expect(pasteSinkHolds("auth", command)).toBe(false);
    expect(pasteSinkHolds("auth", secret)).toBe(false);
  });

  it("drops a command sink at a secret prompt", () => {
    expect(pasteSinkHolds("command", secret)).toBe(false);
    expect(pasteSinkHolds("command", idle)).toBe(false);
  });
});

describe("readClipboardForPaste", () => {
  function deferred() {
    let resolve!: (text: string) => void;
    const promise = new Promise<string>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  it.each(["show run", "show run\nshow version\n"])(
    "keeps the secret sink across a delayed read for %j",
    async (text) => {
      const clipboard = deferred();
      const routed: Array<{ text: string; sink: string | null }> = [];
      // The prompt owns the line when the paste starts; capture must read this.
      const state = { ...secret };
      const run = readClipboardForPaste({
        capture: () => capturePasteSink(state),
        read: () => clipboard.promise,
        route: (pasted, sink) => routed.push({ text: pasted, sink }),
      });
      // The remote prints a normal prompt before the read resolves.
      state.secret = false;
      clipboard.resolve(text);
      await run;
      expect(routed).toEqual([{ text, sink: "secret" }]);
      // The view then re-checks the captured sink and discards the paste.
      expect(pasteSinkHolds("secret", command)).toBe(false);
    },
  );
});
