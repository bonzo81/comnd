import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_RECONNECT_DELAYS_MS,
  AUTO_RECONNECT_STABLE_MS,
  AutoReconnector,
  type AutoReconnectStatus,
} from "./auto-reconnect";

function mk() {
  let attempts = 0;
  const statuses: AutoReconnectStatus[] = [];
  const loop = new AutoReconnector({
    attempt: () => { attempts += 1; },
    onChange: (s) => statuses.push(s),
  });
  return { loop, statuses, attempts: () => attempts };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("AutoReconnector", () => {
  it("waits 1s after connection_lost before the first attempt", () => {
    const { loop, attempts } = mk();
    loop.start();
    expect(loop.state).toEqual({ kind: "waiting", attempt: 1, delayMs: 1_000 });

    vi.advanceTimersByTime(999);
    expect(attempts()).toBe(0);
    vi.advanceTimersByTime(1);
    expect(attempts()).toBe(1);
    expect(loop.state).toEqual({ kind: "connecting", attempt: 1 });
  });

  it("follows the 1/2/4/8/15/30s schedule and never fires a seventh attempt", () => {
    const { loop, attempts } = mk();
    loop.start();

    const delays: number[] = [];
    for (let used = 1; used <= AUTO_RECONNECT_DELAYS_MS.length; used += 1) {
      const state = loop.state;
      expect(state.kind).toBe("waiting");
      if (state.kind !== "waiting") return;
      delays.push(state.delayMs);
      vi.advanceTimersByTime(state.delayMs);
      expect(attempts()).toBe(used);
      loop.onAttemptFailed();
    }

    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 30_000]);
    expect(loop.state).toEqual({ kind: "stopped", reason: "exhausted" });
    expect(loop.looping).toBe(false);

    // A whole hour later, still six attempts: no path retries on its own.
    vi.advanceTimersByTime(60 * 60 * 1_000);
    expect(attempts()).toBe(6);
  });

  it("does not double-schedule when the same attempt reports failure twice", () => {
    const { loop, attempts } = mk();
    loop.start();
    vi.advanceTimersByTime(1_000);
    loop.onAttemptFailed();
    expect(loop.state).toEqual({ kind: "waiting", attempt: 2, delayMs: 2_000 });

    // The IPC rejection and the ssh-disconnected event both report the failure.
    loop.onAttemptFailed();
    expect(loop.state).toEqual({ kind: "waiting", attempt: 2, delayMs: 2_000 });
    vi.advanceTimersByTime(1_999);
    expect(attempts()).toBe(1);
  });

  it("keeps owning the failed attempt so a late duplicate cannot show error UI", () => {
    const { loop } = mk();
    loop.start();
    vi.advanceTimersByTime(1_000);
    expect(loop.ownsFailure).toBe(true);
    loop.onAttemptFailed();
    expect(loop.ownsFailure).toBe(true);
    loop.onAttemptFailed();
    expect(loop.ownsFailure).toBe(true);

    loop.cancel();
    expect(loop.ownsFailure).toBe(false);
  });

  it("refills the budget only after the reconnected session stays up 15s", () => {
    const { loop, attempts } = mk();
    loop.start();
    vi.advanceTimersByTime(1_000);
    loop.onConnected();
    expect(loop.state).toEqual({ kind: "settling", attempt: 1 });

    vi.advanceTimersByTime(AUTO_RECONNECT_STABLE_MS - 1);
    expect(loop.state).toEqual({ kind: "settling", attempt: 1 });
    vi.advanceTimersByTime(1);
    expect(loop.state).toEqual({ kind: "idle" });
    expect(attempts()).toBe(1);

    // A fresh outage after stability starts over at attempt 1.
    loop.start();
    expect(loop.state).toEqual({ kind: "waiting", attempt: 1, delayMs: 1_000 });
  });

  it("stops when the reconnected session drops inside 15s and never retries", () => {
    const { loop, attempts } = mk();
    loop.start();
    vi.advanceTimersByTime(1_000);
    loop.onConnected();
    vi.advanceTimersByTime(5_000);

    loop.start();
    expect(loop.state).toEqual({ kind: "stopped", reason: "unstable" });
    vi.advanceTimersByTime(60 * 60 * 1_000);
    expect(attempts()).toBe(1);
    expect(loop.looping).toBe(false);
  });

  it("does not count an attempt against the budget after a stable session", () => {
    const { loop, attempts } = mk();
    loop.start();
    vi.advanceTimersByTime(1_000);
    loop.onConnected();
    vi.advanceTimersByTime(AUTO_RECONNECT_STABLE_MS);

    loop.start();
    vi.advanceTimersByTime(1_000);
    loop.onConnected();
    vi.advanceTimersByTime(AUTO_RECONNECT_STABLE_MS);
    vi.advanceTimersByTime(1_000 + 2_000 + 4_000 + 8_000 + 15_000);
    expect(attempts()).toBe(2);
  });

  it("stability-checks a session the user finished after an auth hand-over", () => {
    const { loop } = mk();
    loop.start();
    vi.advanceTimersByTime(1_000);
    loop.onAuthRequired();
    // The user answered the prompt and the attempt connected.
    loop.onConnected();
    expect(loop.state).toEqual({ kind: "settling", attempt: 1 });

    // Dropping inside the window still stops the loop for good.
    vi.advanceTimersByTime(3_000);
    loop.start();
    expect(loop.state).toEqual({ kind: "stopped", reason: "unstable" });
  });

  it("hands over to interactive auth and stops without spinning", () => {
    const { loop, attempts } = mk();
    loop.start();
    vi.advanceTimersByTime(1_000);

    loop.onAuthRequired();
    expect(loop.state).toEqual({ kind: "stopped", reason: "auth" });
    // The attempt is now the user's: its failure must reach the normal error
    // UI, so the loop no longer claims it.
    expect(loop.ownsFailure).toBe(false);
    // The auth attempt's later timeout rejection must not restart the loop.
    loop.onAttemptFailed();
    vi.advanceTimersByTime(60 * 60 * 1_000);
    expect(attempts()).toBe(1);
    expect(loop.state).toEqual({ kind: "stopped", reason: "auth" });
  });

  it("keeps claiming a stray failure after the cap is reached", () => {
    // No attempt is in flight once the cap stops the loop, but keeping the
    // claim means a late signal cannot replace the banner with an error overlay.
    const { loop } = mk();
    loop.start();
    for (let i = 0; i < AUTO_RECONNECT_DELAYS_MS.length; i += 1) {
      vi.advanceTimersByTime(AUTO_RECONNECT_DELAYS_MS[i]);
      loop.onAttemptFailed();
    }
    expect(loop.state).toEqual({ kind: "stopped", reason: "exhausted" });
    expect(loop.ownsFailure).toBe(true);
  });

  it("cancels a pending timer and leaves nothing armed", () => {
    const { loop, attempts } = mk();
    loop.start();
    vi.advanceTimersByTime(1_000);
    loop.onAttemptFailed();
    expect(loop.looping).toBe(true);

    loop.cancel();
    expect(loop.state).toEqual({ kind: "idle" });
    vi.advanceTimersByTime(60 * 60 * 1_000);
    expect(attempts()).toBe(1);

    // A later outage is a new loop with a full budget.
    loop.start();
    expect(loop.state).toEqual({ kind: "waiting", attempt: 1, delayMs: 1_000 });
  });

  it("ignores start while idle work is not wanted and while an attempt waits", () => {
    const { loop, attempts } = mk();
    loop.start();
    loop.start();
    expect(loop.state).toEqual({ kind: "waiting", attempt: 1, delayMs: 1_000 });
    vi.advanceTimersByTime(1_000);
    loop.start();
    expect(loop.state).toEqual({ kind: "connecting", attempt: 1 });
    expect(attempts()).toBe(1);
  });

  it("emits each visible state to the banner hook", () => {
    const { loop, statuses } = mk();
    loop.start();
    vi.advanceTimersByTime(1_000);
    loop.onAttemptFailed();
    loop.onAuthRequired();

    expect(statuses.map((s) => s.kind)).toEqual([
      "waiting",
      "connecting",
      "waiting",
      "stopped",
    ]);
  });
});
