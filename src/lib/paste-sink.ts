/**
 * Paste sink — the input context a paste was started in (ADR-031).
 *
 * The clipboard read is asynchronous and the remote can move from a secret or
 * auth prompt to a shell prompt while it is in flight, so the context is
 * captured when the paste starts and re-checked before anything is sent.
 */

export type PasteSink = "command" | "secret" | "auth";

export interface PasteContext {
  /** A shell session owns the line. */
  connected: boolean;
  /** A detected secret prompt owns the line. */
  secret: boolean;
  /** Interactive auth is still collecting a response (no channel yet). */
  auth: boolean;
}

/** The context that will receive a paste, captured when the paste starts. */
export function capturePasteSink(ctx: PasteContext): PasteSink | null {
  if (ctx.connected) return ctx.secret ? "secret" : "command";
  return ctx.auth ? "auth" : null;
}

/** True when the captured sink still owns the input line. */
export function pasteSinkHolds(sink: PasteSink | null, ctx: PasteContext): boolean {
  if (sink === "auth") return !ctx.connected && ctx.auth;
  if (sink === "secret") return ctx.connected && ctx.secret;
  if (sink === "command") return ctx.connected && !ctx.secret;
  return false;
}
