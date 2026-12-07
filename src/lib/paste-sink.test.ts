import { describe, expect, it } from "vitest";
import { capturePasteSink, pasteSinkHolds, type PasteContext } from "./paste-sink";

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
