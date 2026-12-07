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

export interface ClipboardPasteOptions {
  /** Captures the context before the read starts. */
  capture: () => PasteSink | null;
  /** The asynchronous clipboard read. */
  read: () => Promise<string>;
  /** Receives the text and the sink captured before the read. */
  route: (text: string, sink: PasteSink | null) => void;
}

/**
 * Read the clipboard without letting the prompt move the paste's sink. The
 * context is captured before the read starts, so a secret or auth prompt that
 * ends while the read is in flight cannot reclassify the text.
 */
export async function readClipboardForPaste(opts: ClipboardPasteOptions): Promise<void> {
  const sink = opts.capture();
  let text = "";
  try {
    text = await opts.read();
  } catch {
    return;
  }
  if (text) opts.route(text, sink);
}
