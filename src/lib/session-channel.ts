/**
 * SessionChannel — SSH session lifecycle behind a narrow interface.
 *
 * Owns: connect/disconnect/cancel, listener registration, session-ID minting
 * and correlation, the clean-disconnect guard, and connected-at-least-once
 * tracking. Emits normalized {@link SessionEvent}s; a view (or test) subscribes
 * via {@link SessionChannel.on}. Never touches the DOM.
 *
 * Transport is pluggable: {@link TauriTransport} for prod (real IPC + events),
 * an in-memory bus for tests.
 */

import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { sshConnect, sshDisconnect, type SshLinkTarget } from "./tauri-api";
import { mintSessionId } from "./session-id";
import { shouldAcceptEvent } from "./session-filter";

export type ChannelState = "idle" | "connecting" | "connected" | "disconnected" | "error";

export type SessionEvent =
  | { type: "output"; data: Uint8Array; phase: "connecting" | "connected" }
  | { type: "connected" }
  | { type: "disconnected"; reason: string; wasConnected: boolean }
  | { type: "connect-failed"; reason: string }
  | { type: "error"; reason: string }
  | { type: "tofu"; reason: string }
  | { type: "tofu-pending"; hostKey: string; fingerprint: string; keyType: string }
  | { type: "auth-url"; url: string }
  | { type: "auth-interactive" }
  | { type: "auth-round"; prompts: { prompt: string; echo: boolean }[] };

/** Domain payload of every `ssh-*` Tauri event, without the session id the
 *  guard reads first. The Rust emitters in `src-tauri/src/` are the other half
 *  of this contract. */
interface SshEventPayloads {
  "ssh-output": { data: string };
  "ssh-connected": { reason: string };
  "ssh-disconnected": { reason: string };
  "ssh-error": { reason: string };
  "ssh-tofu": { reason: string };
  "ssh-tofu-pending": { host_key: string; fingerprint: string; key_type: string };
  "ssh-auth-url": { url: string };
  "ssh-auth-interactive": Record<string, never>;
  "ssh-auth-round": { prompts: { prompt: string; echo: boolean }[] };
}

export type SshEventName = keyof SshEventPayloads;

/** The registered event set as data. Exported so a test can prove it and the
 *  handler table have not drifted apart; not a public API for other modules. */
export const SSH_EVENT_NAMES = [
  "ssh-output",
  "ssh-connected",
  "ssh-disconnected",
  "ssh-error",
  "ssh-tofu",
  "ssh-tofu-pending",
  "ssh-auth-url",
  "ssh-auth-interactive",
  "ssh-auth-round",
] as const satisfies readonly SshEventName[];

export interface SessionConnectOptions {
  cols: number;
  rows: number;
  /** Transient ssh:// target; null for saved hosts opened normally. */
  linkTarget?: SshLinkTarget | null;
}

/** Abstraction over the SSH IPC + event stream. Prod = Tauri; tests = in-memory. */
export interface SessionTransport {
  connect(hostId: string, opts: SessionConnectOptions, sessionId: number): Promise<void>;
  disconnect(sessionId: number): Promise<void>;
  listen(name: string, handler: (payload: unknown) => void): Promise<UnlistenFn>;
}

export class TauriTransport implements SessionTransport {
  async connect(hostId: string, opts: SessionConnectOptions, sessionId: number): Promise<void> {
    await sshConnect({
      hostId,
      cols: opts.cols,
      rows: opts.rows,
      sessionId,
      linkTarget: opts.linkTarget ?? null,
    });
  }

  async disconnect(sessionId: number): Promise<void> {
    await sshDisconnect(sessionId);
  }

  listen(name: string, handler: (payload: unknown) => void): Promise<UnlistenFn> {
    return listen<unknown>(name, (event) => handler(event.payload));
  }
}

export class SessionChannel {
  private _state: ChannelState = "idle";
  private _sessionId: number | null = null;
  private cleanDisconnect = false;
  private connectedAtLeastOnce = false;
  private unlisteners: UnlistenFn[] = [];
  private listeners: ((e: SessionEvent) => void)[] = [];

  constructor(private readonly transport: SessionTransport) {}

  get state(): ChannelState {
    return this._state;
  }

  get sessionId(): number | null {
    return this._sessionId;
  }

  /** Subscribe to normalized events. Returns an unsubscribe function. */
  on(cb: (e: SessionEvent) => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }

  private emit(e: SessionEvent): void {
    for (const cb of this.listeners) cb(e);
  }

  /**
   * Register listeners and open the SSH connection.
   * Idempotent — drops any prior listeners first so reconnect is safe.
   * `sessionId` lets the caller pre-mint the id (so a tab can be keyed by it
   * before the connection exists); omitted on reconnect, which mints a new
   * transport id while the tab keeps its original key.
   * Sets state to "error" and rethrows if the connect IPC fails.
   */
  async connect(
    hostId: string,
    opts: SessionConnectOptions,
    sessionId?: number,
  ): Promise<void> {
    this.unlistenAll();

    this._state = "connecting";
    this.cleanDisconnect = false;
    this.connectedAtLeastOnce = false;
    const sid = sessionId ?? mintSessionId();
    this._sessionId = sid;

    try {
      await this.registerListeners(sid);
      await this.transport.connect(hostId, opts, sid);
    } catch (err) {
      this.unlistenAll();
      this._state = "error";
      throw err;
    }
  }

  /** User-initiated disconnect. Marks the session clean so the resulting
   *  ssh-disconnected event is swallowed by the channel (view handles teardown). */
  async disconnect(): Promise<void> {
    this.cleanDisconnect = true;
    if (this._sessionId != null) {
      try {
        await this.transport.disconnect(this._sessionId);
      } catch {
        // already gone
      }
    }
  }

  /** Full teardown: drop listeners and reset state. Does NOT call transport.disconnect. */
  dispose(): void {
    this.unlistenAll();
    this.listeners = [];
    this._sessionId = null;
    this.cleanDisconnect = false;
    this.connectedAtLeastOnce = false;
    this._state = "idle";
  }

  private unlistenAll(): void {
    for (const u of this.unlisteners) u();
    this.unlisteners = [];
  }

  private base64ToBytes(b64: string): Uint8Array {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /** Normalised handlers, one per registered event. The stale-session guard is
   *  applied once in {@link registerListeners}, not per handler. */
  private handlers(): { [K in SshEventName]: (p: SshEventPayloads[K]) => void } {
    return {
      "ssh-output": (p) => {
        const bytes = this.base64ToBytes(p.data);
        this.emit({ type: "output", data: bytes, phase: this._state === "connected" ? "connected" : "connecting" });
      },
      "ssh-connected": () => {
        this.cleanDisconnect = false;
        this.connectedAtLeastOnce = true;
        this._state = "connected";
        this.emit({ type: "connected" });
      },
      "ssh-disconnected": (p) => {
        // User-initiated — the view drives teardown itself.
        if (this.cleanDisconnect) return;
        if (!this.connectedAtLeastOnce) {
          this._state = "error";
          this.emit({ type: "connect-failed", reason: p.reason });
          return;
        }
        const wasConnected = this._state === "connected";
        this._state = "disconnected";
        this.emit({ type: "disconnected", reason: p.reason, wasConnected });
      },
      "ssh-error": (p) => {
        this._state = "error";
        this.emit({ type: "error", reason: p.reason });
      },
      "ssh-tofu": (p) => {
        this.emit({ type: "tofu", reason: p.reason });
      },
      "ssh-tofu-pending": (p) => {
        this.emit({ type: "tofu-pending", hostKey: p.host_key, fingerprint: p.fingerprint, keyType: p.key_type });
      },
      "ssh-auth-url": (p) => {
        this.emit({ type: "auth-url", url: p.url });
      },
      "ssh-auth-interactive": () => {
        this.emit({ type: "auth-interactive" });
      },
      "ssh-auth-round": (p) => {
        this.emit({ type: "auth-round", prompts: p.prompts });
      },
    };
  }

  private async registerListeners(sid: number): Promise<void> {
    const handlers = this.handlers();
    for (const name of SSH_EVENT_NAMES) {
      this.unlisteners.push(
        await this.transport.listen(name, (raw) => {
          if (!shouldAcceptEvent((raw as { session_id: number }).session_id, sid)) return;
          (handlers[name] as (p: unknown) => void)(raw);
        }),
      );
    }
  }
}
