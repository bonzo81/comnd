/**
 * Auto-reconnect state machine for a session that dropped for a network reason
 * (issue #329). DOM-free: TerminalView drives it with lifecycle events and it
 * calls back into the view's existing `reconnect()` path.
 *
 * One timer at a time, reused for both the next-attempt delay and the 15-second
 * stability check, so a view can never end up with two pending timers.
 *
 * The budget is per outage: an attempt that connects arms the stability check,
 * and only 15 seconds of uptime refills it. A drop inside that window stops the
 * loop for good — nothing here schedules an attempt without a prior
 * `connection_lost` from a live session.
 */

/** Delay before each attempt. Length is the attempt cap. */
export const AUTO_RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;

/** At most this many automatic attempts per outage. */
export const AUTO_RECONNECT_MAX_ATTEMPTS = AUTO_RECONNECT_DELAYS_MS.length;

/** Uptime that proves a reconnected session is stable and refills the budget. */
export const AUTO_RECONNECT_STABLE_MS = 15_000;

export type AutoReconnectStopReason = "exhausted" | "unstable" | "auth" | "cancelled";

export type AutoReconnectStatus =
  | { kind: "idle" }
  | { kind: "waiting"; attempt: number; delayMs: number }
  | { kind: "connecting"; attempt: number }
  | { kind: "settling"; attempt: number }
  | { kind: "stopped"; reason: AutoReconnectStopReason };

export interface AutoReconnectHooks {
  /** Open one connection attempt through the caller's existing connect path. */
  attempt(): void;
  /** The visible state changed (banner copy). Also fires for idle. */
  onChange(status: AutoReconnectStatus): void;
}

export class AutoReconnector {
  private status: AutoReconnectStatus = { kind: "idle" };
  private timer: number | null = null;
  /** Attempts used in this outage; reset by the 15-second stability check. */
  private attempts = 0;
  /**
   * An attempt this loop dispatched owns the current failure. Set when an
   * attempt starts and cleared on connect, cancel, or a new outage — not when
   * an attempt fails, so a late duplicate failure signal for the same attempt
   * is still attributed to the loop and never surfaces error UI.
   */
  private autoAttempt = false;

  constructor(private readonly hooks: AutoReconnectHooks) {}

  get state(): AutoReconnectStatus {
    return this.status;
  }

  /** A loop is running: waiting for the next attempt or attempting now. */
  get looping(): boolean {
    return this.status.kind === "waiting" || this.status.kind === "connecting";
  }

  /** True while a failure signal belongs to an attempt this loop dispatched. */
  get ownsFailure(): boolean {
    return this.autoAttempt;
  }

  /**
   * A live session dropped with `connection_lost`. Starts a fresh outage, or —
   * when a reconnected session drops before it has been stable — stops instead
   * of retrying, because the connection keeps failing.
   */
  start(): void {
    if (this.status.kind === "settling") {
      this.stop("unstable");
      return;
    }
    if (this.status.kind !== "idle") return;
    this.attempts = 0;
    this.schedule(1);
  }

  /**
   * The session connected. Arms the 15-second stability check.
   *
   * A session completed by the user after an auth hand-over counts too: the
   * outage is still in progress, so it gets the same stability window before
   * the budget refills (and a drop inside the window still stops the loop).
   */
  onConnected(): void {
    this.autoAttempt = false;
    const afterHandover = this.status.kind === "stopped" && this.status.reason === "auth";
    if (this.status.kind !== "connecting" && !afterHandover) return;
    const attempt = this.status.kind === "connecting" ? this.status.attempt : this.attempts;
    this.clearTimer();
    this.status = { kind: "settling", attempt };
    this.hooks.onChange(this.status);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      // Stable: the next outage gets a full budget again.
      this.attempts = 0;
      this.status = { kind: "idle" };
      this.hooks.onChange(this.status);
    }, AUTO_RECONNECT_STABLE_MS);
  }

  /**
   * The attempt's connection failed (IPC rejection, connect-failed, or error).
   * Schedules the next attempt, or stops at the cap. A signal for an attempt
   * this loop does not own is ignored.
   */
  onAttemptFailed(): void {
    if (this.status.kind !== "connecting") return;
    const used = this.attempts;
    if (used >= AUTO_RECONNECT_MAX_ATTEMPTS) {
      this.stop("exhausted");
      return;
    }
    this.schedule(used + 1);
  }

  /**
   * The device asked for interactive authentication mid-attempt. Hand the
   * session over to the normal in-terminal prompt and never retry it here.
   */
  onAuthRequired(): void {
    if (this.status.kind !== "connecting" && this.status.kind !== "waiting") return;
    this.stop("auth");
  }

  /** User action or teardown: drop the pending timer and stop the loop. */
  cancel(): void {
    this.clearTimer();
    this.autoAttempt = false;
    if (this.status.kind === "idle") return;
    this.status = { kind: "idle" };
    this.hooks.onChange(this.status);
  }

  private schedule(attempt: number): void {
    this.clearTimer();
    const delayMs = AUTO_RECONNECT_DELAYS_MS[attempt - 1];
    this.status = { kind: "waiting", attempt, delayMs };
    this.hooks.onChange(this.status);
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.attempts = attempt;
      this.autoAttempt = true;
      this.status = { kind: "connecting", attempt };
      this.hooks.onChange(this.status);
      this.hooks.attempt();
    }, delayMs);
  }

  private stop(reason: AutoReconnectStopReason): void {
    this.clearTimer();
    // An auth hand-over leaves the attempt running under the user's control:
    // its later failure (rejected password, the 120s timeout) must reach the
    // normal error UI instead of being suppressed as a retry failure. A
    // finished loop — cap reached, or a drop inside the stability window —
    // keeps ownership, so no stray signal can paint an error over the banner.
    if (reason === "auth") this.autoAttempt = false;
    this.status = { kind: "stopped", reason };
    this.hooks.onChange(this.status);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
