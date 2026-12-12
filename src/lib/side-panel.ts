/**
 * Side panel state — one app-wide panel that follows the active tab
 * (ADR-013), which can live in one of two homes:
 *
 * - docked: inside the active terminal view, pushing the terminal narrower
 *   (ADR-003 — never an overlay);
 * - undocked: in its own OS window, so the terminal takes the full width
 *   (docs/plans/066-plan-side-panel-undock.md).
 *
 * This module owns the choice of home, the open flag, the docked width and the
 * content snapshot both homes render. It always starts closed: the app never
 * reopens the panel at launch, even when it was quit undocked, because a second
 * window appearing before the user asks for it reads as a startup bug.
 *
 * Nothing here touches the keystroke or suggestion path: snapshots change when
 * the panel's subject changes (prompt idle, selection move, replay reload), not
 * once per key.
 */

import type {
  Command,
  NetBoxDevicePeer,
  NetBoxDeviceSummary,
  PanelConfig,
  ReplayCommand,
  SftpDirectory,
  SftpEntry,
} from "./tauri-api";
import type { NetBoxPeerMatch, NetBoxPeerSession, NetBoxResolvedPeer } from "./netbox-peer";
import {
  netboxGetConfig,
  netboxGetDeviceSummary,
  panelClose,
  panelGetState,
  panelOpen,
  panelSetDockedWidth,
  panelSetUndocked,
} from "./tauri-api";
import { linkNetboxSummary, netboxBaseUrl, type NetBoxLinkedSummary } from "./netbox-url";
import { isNetboxHostId } from "./netbox-host";
import type { EventsSnapshot } from "./terminal-events";

export type SidePanelMode = "kb" | "replay" | "netbox" | "events" | "files";

/** What the panel is currently about. Raw command data, never markup, so both
 *  homes run the same renderer over the same value and cannot drift. The
 *  NetBox summary already has its peers resolved against Comnd's hosts, its
 *  live sessions named, and every link composed from the configured base URL,
 *  so the undocked window never needs the host list or app config. */
export type NetBoxResolvedSummary = NetBoxLinkedSummary;

export interface FilesTransfer {
  id: string;
  direction: "upload" | "download";
  name: string;
  current?: string;
  transferred: number;
  total: number;
  cancellable: boolean;
  cancelling: boolean;
}

export interface FilesTreeBranch {
  expanded: boolean;
  entries?: SftpEntry[];
  loading?: boolean;
  error?: string;
}

export interface FilesTreeState {
  rootPath: string;
  branches: Record<string, FilesTreeBranch>;
}

export type SidePanelSnapshot =
  | EventsSnapshot
  | { kind: "files"; sessionId: number; directory: SftpDirectory; tree?: FilesTreeState; loadingPath?: string; error?: string; transfer?: FilesTransfer }
  | { kind: "detail"; command: Command; referenceUrl: string | null }
  | { kind: "placeholder"; text: string }
  | { kind: "replay"; items: ReplayCommand[]; platform: string }
  | { kind: "netbox"; hostId: string; phase: "loading" }
  | { kind: "netbox"; hostId: string; phase: "ready"; summary: NetBoxResolvedSummary }
  | { kind: "netbox"; hostId: string; phase: "error"; message: string }
  /** No device behind the selected NetBox page: a non-NetBox host (named) or
   *  no active session at all (`hostName` null). */
  | { kind: "netbox"; phase: "empty"; hostName: string | null };

export interface SidePanelState {
  open: boolean;
  undocked: boolean;
  dockedWidth: number;
  mode: SidePanelMode;
  eventsEnabled?: boolean;
  /**
   * `netbox:<id>` of the active tab's host when that host came from NetBox,
   * else null. Both homes show the NetBox tab from this one field plus the
   * selected mode: a user host therefore never has the tab, but the empty
   * NetBox page the user is on keeps it until they leave that page. Published
   * to the undocked window with the rest of the state.
   */
  netboxHostId: string | null;
  snapshot: SidePanelSnapshot;
}

/**
 * Messages the undocked window sends back. `play` and `add` need the live SSH
 * session and its dialogs, so they are forwarded to the terminal view rather
 * than handled here.
 */
export type SidePanelAction =
  | { type: "event-filter"; owner: string; query: string; ruleId?: string; checked?: boolean; queryId?: string }
  | { type: "event-navigate"; owner: string; target: string }
  | { type: "event-add-temporary"; owner: string; text: string }
  | { type: "event-remove-temporary"; owner: string; id: string }
  | { type: "files-navigate"; sessionId: number; path: string }
  | { type: "files-toggle-directory"; sessionId: number; path: string }
  | { type: "files-refresh"; sessionId: number }
  | { type: "files-upload"; sessionId: number; path: string; folder?: boolean }
  | { type: "files-download"; sessionId: number; path: string; name: string; folder?: boolean }
  | { type: "files-cancel"; sessionId: number; transferId: string }
  | { type: "dock" }
  | { type: "close" }
  | { type: "mode"; mode: SidePanelMode }
  | { type: "retry-netbox" }
  | { type: "refresh-netbox" }
  | { type: "connect"; hostId: string }
  | { type: "switch"; sessionId: number }
  | { type: "open-url"; url: string }
  | { type: "play"; id: string }
  | { type: "add" }
  | { type: "run"; command: string };

export interface SidePanelDeps {
  /** Persisted home, docked width and window geometry. */
  getConfig: () => Promise<PanelConfig>;
  setUndocked: (undocked: boolean) => Promise<void>;
  setDockedWidth: (width: number) => Promise<number>;
  openWindow: () => Promise<unknown>;
  closeWindow: () => Promise<void>;
  /** One live NetBox device summary, fetched fresh from the backend. */
  loadNetbox: (hostId: string) => Promise<NetBoxDeviceSummary>;
  /** Resolve a cabled peer against Comnd's loaded hosts. Supplied by the main
   *  window, which owns the host list; the renderer and the undocked window
   *  never receive a lookup callback. */
  resolvePeerHost: (peer: NetBoxDevicePeer) => NetBoxPeerMatch | null;
  /** The live session for a matched host, with the tab bar's label. Supplied
   *  by the main window, which owns the tabs; null keeps the peer on Connect. */
  resolvePeerSession: (hostId: string) => NetBoxPeerSession | null;
  /** The configured NetBox base URL, or null when NetBox is not configured. */
  getNetboxBaseUrl: () => Promise<string | null>;
  /** Mirror the state into the undocked window. Called only when it is both
   *  open and undocked, so no IPC happens for the docked home. */
  publish: (state: SidePanelState) => void;
}

/** Mirrors the Rust clamp (panel.rs DOCKED_WIDTH_MIN/MAX) so a drag and a
 *  hand-edited config agree about how narrow the docked panel may get. */
export const DOCKED_WIDTH_MIN = 240;
export const DOCKED_WIDTH_MAX = 1200;
const DEFAULT_DOCKED_WIDTH = 320;
const WIDTH_PERSIST_DEBOUNCE_MS = 400;

const PLACEHOLDER_SELECT = "Select a suggestion to see command details";
const PLACEHOLDER_TYPING = "Start typing to see suggestions";

const defaultDeps: SidePanelDeps = {
  getConfig: panelGetState,
  setUndocked: panelSetUndocked,
  setDockedWidth: panelSetDockedWidth,
  openWindow: panelOpen,
  closeWindow: panelClose,
  loadNetbox: netboxGetDeviceSummary,
  resolvePeerHost: () => null,
  resolvePeerSession: () => null,
  getNetboxBaseUrl: async () => {
    try {
      return (await netboxGetConfig()).config.base_url;
    } catch {
      return null;
    }
  },
  publish: () => {},
};

function clampWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_DOCKED_WIDTH;
  return Math.min(DOCKED_WIDTH_MAX, Math.max(DOCKED_WIDTH_MIN, Math.round(width)));
}

let deps: SidePanelDeps = defaultDeps;
let state: SidePanelState = initialState();
const listeners = new Set<(state: SidePanelState) => void>();
const actionListeners = new Set<(action: SidePanelAction) => void>();
let widthTimer: ReturnType<typeof setTimeout> | null = null;
/** Invalidates a NetBox fetch whose subject changed (host or tab switch). */
let netboxSeq = 0;
/**
 * One device summary per terminal-view session, keyed by the view object and
 * then by `netbox:<id>`, for as long as that SSH session lives. The raw
 * summary is held (not the resolved one), so every display re-runs peer
 * resolution and keeps Switch/Connect labels current. Entries never outlive
 * their session: `releaseSidePanelNetboxSession` drops them when a view ends.
 * The frontend is the only cache — the backend still fetches on request.
 */
const netboxCache = new Map<
  object,
  Map<string, { summary: NetBoxDeviceSummary; baseUrl: string | null }>
>();
/** The fetch currently in flight, so re-selecting the tab cannot start a
 *  second one for the same subject. */
let netboxInFlight: { seq: number; owner: object; hostId: string } | null = null;
/**
 * View that published the NetBox subject. The host id is not enough: two
 * duplicate sessions can share one id, so the outgoing view's clear must not
 * remove the incoming view's subject.
 */
let publishedNetboxOwner: object | null = null;
/**
 * View that last published whatever the NetBox page shows, including the empty
 * pane for a non-NetBox host. Only that view's session end may replace the
 * pane with the "no active session" state.
 */
let publishedSubjectOwner: object | null = null;
/** Display name behind the current empty pane, so the same view reconnecting
 *  to another non-NetBox host is not swallowed by the unchanged-subject return. */
let publishedSubjectHostName: string | null = null;
/** Serialises the lifecycle steps; see `applyPanelLifecycle`. */
let lifecycle: Promise<void> = Promise.resolve();
/** Bumped by every lifecycle request, so a completion can tell whether it still
 *  owns the state it is about to publish or roll back. */
let lifecycleSeq = 0;
/** Best-effort mirror of the window Rust owns. Rust's open/close are
 *  idempotent, so a wrong guess costs one no-op call, never a second window. */
let windowOpen = false;
/** The home actually written to the config, so a failed write knows what to
 *  restore and a later step does not rewrite it. */
let persistedHome = false;
/** A home the user asked for whose write has not finished yet. Kept apart from
 *  `state.undocked` so no other update — a snapshot, a mode change — can publish
 *  a home the config does not have. */
let requestedHome: boolean | null = null;

function initialState(): SidePanelState {
  return {
    open: false,
    undocked: false,
    dockedWidth: DEFAULT_DOCKED_WIDTH,
    mode: "kb",
    netboxHostId: null,
    snapshot: { kind: "placeholder", text: PLACEHOLDER_SELECT },
  };
}

export function getSidePanelState(): SidePanelState {
  return state;
}

export function subscribeSidePanel(listener: (state: SidePanelState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Terminal-scoped panel actions (play a replay command, add one). */
export function onSidePanelAction(listener: (action: SidePanelAction) => void): () => void {
  actionListeners.add(listener);
  return () => actionListeners.delete(listener);
}

function setState(patch: Partial<SidePanelState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) listener(state);
  if (state.open && state.undocked) deps.publish(state);
}

/**
 * Read the persisted home and docked width. Deliberately leaves `open` false:
 * the panel's visibility is a session decision, never a startup decision.
 *
 * `overrides` supplies the environment this instance runs in — the app passes
 * the cross-window publisher; tests pass fakes. Anything omitted keeps the
 * Tauri IPC defaults.
 */
export async function initSidePanel(overrides: Partial<SidePanelDeps> = {}): Promise<void> {
  deps = { ...deps, ...overrides };
  try {
    const panel = await deps.getConfig();
    persistedHome = panel.undocked;
    setState({ undocked: panel.undocked, dockedWidth: clampWidth(panel.docked_width) });
  } catch {
    // Unreadable config — the defaults stand and the panel stays docked.
  }
}

export function toggleSidePanel(): void {
  if (state.open) closeSidePanel();
  else openSidePanel();
}

/**
 * The shortcut's home cycle: closed opens in the persisted home, a docked panel
 * undocks, an undocked one docks. Hiding stays on the toolbar toggle and Escape
 * in the panel window, so the shortcut can always reach both homes by key.
 */
export function cycleSidePanel(): void {
  if (!state.open) {
    openSidePanel();
    return;
  }
  void setPanelUndocked(!wantedHome());
}

/** The home last asked for, which may be a step ahead of the published one. */
function wantedHome(): boolean {
  return requestedHome ?? state.undocked;
}

/**
 * Bring the native window in line with the current home: exactly one window,
 * open exactly when the panel is open and undocked.
 *
 * Only ever called from inside a lifecycle step, so two home changes cannot
 * overlap. It re-checks after creating the window against the *requested* home,
 * because a dock can land while that call is in flight.
 */
async function syncPanelWindow(): Promise<void> {
  const wanted = state.open && state.undocked;
  if (wanted === windowOpen) return;
  if (!wanted) {
    await deps.closeWindow();
    windowOpen = false;
    return;
  }
  await deps.openWindow();
  windowOpen = true;
  if (!(state.open && wantedHome())) {
    await deps.closeWindow();
    windowOpen = false;
  }
}

function enqueue(step: () => Promise<void>): Promise<void> {
  const next = lifecycle.then(step, step);
  // A failure must not poison the queue: the next request retries.
  lifecycle = next.catch(() => {});
  return next;
}

/**
 * Persist the requested home, then make the native window match it — one
 * serialised step per request.
 *
 * The write and the window effect once ran outside the queue, so an undock write
 * could land after a dock write and leave the saved home wrong for the next
 * launch. The requested home is held apart from the published one, so no other
 * update during the write can announce a home the config does not have; each
 * step reads the request when it runs and publishes only after the write
 * succeeds.
 */
function applyPanelLifecycle(): Promise<void> {
  const seq = ++lifecycleSeq;
  return enqueue(async () => {
    const target = wantedHome();
    if (persistedHome !== target) {
      try {
        await deps.setUndocked(target);
        persistedHome = target;
        // A successful dock destroyed the window inside that same command, so
        // the reconcile below must not ask for a second close.
        if (!target) windowOpen = false;
      } catch (error) {
        // Rust kept the old home, and nothing was published, so there is
        // nothing to roll back — only a failure to report.
        if (seq === lifecycleSeq) {
          requestedHome = null;
          setSidePanelError(
            `Failed to ${target ? "undock" : "dock"} the side panel: ${error}`,
          );
        }
        return;
      }
    }
    // The config now agrees with the request, so the home may be published.
    // Only this step's own request is cleared: a newer one has to survive to be
    // written by its own step.
    if (seq === lifecycleSeq) requestedHome = null;
    if (state.undocked !== target) state = { ...state, undocked: target };
    // Publish the new home / open state only now: the config and the native
    // window are in step with it.
    if (seq === lifecycleSeq) setState({});
    try {
      await syncPanelWindow();
    } catch (error) {
      if (seq !== lifecycleSeq) return;
      // Nothing is showing, so the toggle has to stay usable: leaving `open`
      // true with no window would make every later open return early.
      if (!windowOpen && state.open && state.undocked) {
        state = { ...state, open: false };
        setState({});
      }
      setSidePanelError(`Failed to open the panel window: ${error}`);
    }
  });
}

export function openSidePanel(): void {
  if (state.open) return;
  state = { ...state, open: true };
  // Reopening a panel whose subject is the live NetBox tab reveals a held
  // summary, or fetches only when that device has none; nothing is fetched
  // while the panel is closed.
  if (state.mode === "netbox" && state.netboxHostId) showNetbox(false);
  void applyPanelLifecycle();
}

export function closeSidePanel(): void {
  if (!state.open) return;
  state = { ...state, open: false };
  void applyPanelLifecycle();
}

/**
 * The undocked window was closed at the OS level (native close button or
 * Escape). Rust already destroyed it, so this only records the intent — calling
 * closeWindow again would be a second close of a window that is gone.
 */
export function handlePanelWindowClosed(): void {
  windowOpen = false;
  if (!state.open) return;
  state = { ...state, open: false };
  lifecycleSeq++;
  setState({});
}

/**
 * Move the panel between its two homes. Undocking opens the window at its saved
 * geometry when the panel is showing; docking destroys it and the terminal view
 * restores the docked width. Repeated calls in the same direction are no-ops,
 * which is what keeps a second panel window from ever existing.
 *
 * The home is only announced once the write succeeds; a failed one leaves the
 * panel where it was and reports the failure in the pane.
 */
export function setPanelUndocked(undocked: boolean): Promise<void> {
  if (wantedHome() === undocked) return Promise.resolve();
  requestedHome = undocked;
  return applyPanelLifecycle();
}

export function setSidePanelMode(mode: SidePanelMode): void {
  if (mode === "netbox") {
    if (!state.netboxHostId) return;
    // Selecting the tab again shows the held summary; it only fetches when
    // this device has none (after a failure, or before the first load).
    if (state.mode === "netbox") {
      showNetbox(false);
      return;
    }
    setState({
      mode,
      snapshot: netboxSnapshotFor(state.netboxHostId, publishedNetboxOwner),
    });
    showNetbox(false);
    return;
  }
  if (state.mode === mode) return;
  // Leaving NetBox invalidates a fetch that has not landed yet.
  if (state.mode === "netbox") invalidateNetboxFetch();
  // Switching back to the KB tab shows the idle hint again; the terminal view
  // refills it from the live prompt on the next idle detection.
  const snapshot: SidePanelSnapshot =
    mode === "kb" ? { kind: "placeholder", text: PLACEHOLDER_TYPING } :
    mode === "files" ? { kind: "placeholder", text: "Loading remote files..." } : state.snapshot;
  setState({ mode, snapshot });
}

/** A failed replay load reports in place, in the same pane it would fill. */
export function setSidePanelError(text: string): void {
  setState({ snapshot: { kind: "placeholder", text } });
}

export function setSidePanelSnapshot(snapshot: SidePanelSnapshot): void {
  setState({ snapshot });
}

export function setSidePanelEventsEnabled(enabled: boolean): void {
  setState({ eventsEnabled: enabled });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Cache lookup for one device fetched by one session. */
function cachedNetbox(
  owner: object | null,
  hostId: string,
): { summary: NetBoxDeviceSummary; baseUrl: string | null } | null {
  if (!owner) return null;
  return netboxCache.get(owner)?.get(hostId) ?? null;
}

/** A ready snapshot rebuilt from a raw entry, so peers and links are current. */
function readySnapshot(
  hostId: string,
  entry: { summary: NetBoxDeviceSummary; baseUrl: string | null },
): SidePanelSnapshot {
  return {
    kind: "netbox",
    hostId,
    phase: "ready",
    summary: resolveNetboxSummary(entry.summary, entry.baseUrl),
  };
}

/** The pane for `hostId`: its held entry when there is one, else loading. */
function netboxSnapshotFor(hostId: string, owner: object | null): SidePanelSnapshot {
  const cached = cachedNetbox(owner, hostId);
  return cached ? readySnapshot(hostId, cached) : { kind: "netbox", hostId, phase: "loading" };
}

/** Drop an in-flight fetch's right to land: its subject has moved. */
function invalidateNetboxFetch(): void {
  netboxSeq++;
  netboxInFlight = null;
}

/**
 * Show the current device from its session's held entry when one exists, and
 * fetch only when it does not. `force` is the Refresh/Retry path: exactly one
 * fresh fetch, even while a held entry is on screen.
 */
function showNetbox(force: boolean): void {
  const hostId = state.netboxHostId;
  const owner = publishedNetboxOwner;
  if (!hostId || !owner) return;
  if (!force) {
    const cached = cachedNetbox(owner, hostId);
    if (cached) {
      const snapshot = state.snapshot;
      if (
        snapshot.kind === "netbox" &&
        snapshot.phase === "ready" &&
        snapshot.hostId === hostId
      ) {
        return;
      }
      invalidateNetboxFetch();
      setSidePanelSnapshot(readySnapshot(hostId, cached));
      return;
    }
    // Re-selecting a tab mid-load is not a second selection.
    if (netboxInFlight && netboxInFlight.owner === owner && netboxInFlight.hostId === hostId) {
      return;
    }
  }
  void fetchNetbox(hostId, owner);
}

/**
 * Fetch one device's summary. The pane is replaced with a loading snapshot
 * first, so a failure can never leave the previous device's values on screen;
 * a failure also leaves no held entry for that device. A response whose
 * subject or owning session has moved on is neither shown nor cached.
 */
async function fetchNetbox(hostId: string, owner: object): Promise<void> {
  const seq = ++netboxSeq;
  netboxCache.get(owner)?.delete(hostId);
  netboxInFlight = { seq, owner, hostId };
  setSidePanelSnapshot({ kind: "netbox", hostId, phase: "loading" });
  const stillCurrent = () =>
    seq === netboxSeq &&
    state.netboxHostId === hostId &&
    state.mode === "netbox" &&
    publishedNetboxOwner === owner;
  try {
    const [summary, rawBaseUrl] = await Promise.all([
      deps.loadNetbox(hostId),
      deps.getNetboxBaseUrl().catch(() => null),
    ]);
    if (!stillCurrent()) return;
    const baseUrl = netboxBaseUrl(rawBaseUrl);
    let entries = netboxCache.get(owner);
    if (!entries) {
      entries = new Map();
      netboxCache.set(owner, entries);
    }
    entries.set(hostId, { summary, baseUrl });
    netboxInFlight = null;
    setSidePanelSnapshot(readySnapshot(hostId, { summary, baseUrl }));
  } catch (error) {
    if (!stillCurrent()) return;
    netboxInFlight = null;
    setSidePanelSnapshot({
      kind: "netbox",
      hostId,
      phase: "error",
      message: `Failed to load NetBox device details: ${errorMessage(error)}`,
    });
  }
}

/**
 * Resolve cabled peers against Comnd's hosts and live tabs, then compose every
 * NetBox link from the configured base URL. The undocked window renders only
 * what it receives, so it must not need the host list, the tab list or config;
 * an unmatched peer carries nulls and renders as text.
 */
function resolveNetboxSummary(
  summary: NetBoxDeviceSummary,
  baseUrl: string | null,
): NetBoxResolvedSummary {
  const peers: NetBoxResolvedPeer[] = summary.peers.map((peer) => {
    const match = deps.resolvePeerHost(peer);
    const session = match ? deps.resolvePeerSession(match.hostId) : null;
    return {
      ...peer,
      hostId: match?.hostId ?? null,
      label: match?.label ?? null,
      sessionId: session?.sessionId ?? null,
      sessionLabel: session?.label ?? null,
    };
  });
  return linkNetboxSummary(summary, baseUrl, peers);
}

/**
 * A tab opened, closed or died while the NetBox tab kept its subject. Rebuild
 * the ready snapshot from the session's held summary so a peer whose session
 * went away falls back from Switch to Connect (and vice versa) without a
 * refetch. A different host or a loading/error/empty pane is left alone.
 */
export function notifySidePanelSessionsChanged(): void {
  const snapshot = state.snapshot;
  if (state.mode !== "netbox") return;
  if (snapshot.kind !== "netbox" || snapshot.phase !== "ready") return;
  const cached = cachedNetbox(publishedNetboxOwner, snapshot.hostId);
  if (!cached) return;
  setSidePanelSnapshot(readySnapshot(snapshot.hostId, cached));
}

/** Retry from the error pane; both homes share this one forced fetch. */
export function retrySidePanelNetbox(): void {
  showNetbox(true);
}

/** Refresh from the ready pane: one fresh fetch for the current device. */
export function refreshSidePanelNetbox(): void {
  showNetbox(true);
}

/**
 * Publish the active tab's host. A NetBox host makes the tab available in both
 * homes; a user host or no active tab keeps the user's selected page and shows
 * the empty pane naming that host (or saying there is no session) instead of
 * falling back to KB. No fetch happens unless the panel is already open on
 * NetBox and the device has no held summary.
 *
 * `owner` is the calling terminal view. Ownership, not the host id alone,
 * decides whether a later clear may remove the subject, because duplicate
 * sessions can share one NetBox host id.
 */
export function setSidePanelNetboxHost(
  hostId: string | null,
  owner: object | null,
  hostName: string | null = null,
): void {
  // Only the `netbox:<id>` form can publish a NetBox tab; a user host id is
  // normalised away even if a caller passes one by mistake.
  const netboxHostId = hostId && isNetboxHostId(hostId) ? hostId : null;
  const netboxOwner = netboxHostId ? owner : null;
  const subjectHostName = netboxHostId ? null : hostName;
  if (
    state.netboxHostId === netboxHostId &&
    publishedNetboxOwner === netboxOwner &&
    publishedSubjectOwner === owner &&
    publishedSubjectHostName === subjectHostName
  ) {
    return;
  }
  publishedNetboxOwner = netboxOwner;
  publishedSubjectOwner = owner;
  publishedSubjectHostName = subjectHostName;
  // A fetch still in flight belongs to the previous host/owner.
  invalidateNetboxFetch();
  if (!netboxHostId) {
    if (state.mode !== "netbox") {
      setState({ netboxHostId: null });
      return;
    }
    // The selected page survives the hand-off: NetBox stays active and says
    // whose device it cannot show.
    setState({
      netboxHostId: null,
      snapshot: { kind: "netbox", phase: "empty", hostName: subjectHostName },
    });
    return;
  }
  const showingNetbox = state.mode === "netbox";
  const patch: Partial<SidePanelState> = { netboxHostId };
  if (showingNetbox) patch.snapshot = netboxSnapshotFor(netboxHostId, owner);
  setState(patch);
  if (showingNetbox && state.open) showNetbox(false);
}

/**
 * The view that just gave up the app-wide panel clears the host only when it is
 * still the published owner, so activation order cannot clear the incoming
 * view's subject — including when both sessions share one NetBox host id. The
 * mode is left alone, so the selected page survives; the incoming view's
 * `setSidePanelNetboxHost` supplies the pane. Held summaries belong to their
 * sessions and are not touched here.
 */
export function clearSidePanelNetboxHost(owner: object): void {
  if (publishedNetboxOwner !== owner) return;
  publishedNetboxOwner = null;
  publishedSubjectOwner = null;
  publishedSubjectHostName = null;
  invalidateNetboxFetch();
  setState({ netboxHostId: null });
}

/**
 * The session behind `owner` ended, so its held summaries go with it. If that
 * view was the pane's subject, the NetBox page is emptied: it stays selected
 * with the "no active session" pane, and its host id is cleared too, so the tab
 * cannot outlive the subject when another page is showing. A reconnect
 * republishes this host and therefore fetches again.
 */
export function releaseSidePanelNetboxSession(owner: object): void {
  netboxCache.delete(owner);
  if (publishedNetboxOwner === owner) publishedNetboxOwner = null;
  if (publishedSubjectOwner !== owner) return;
  publishedSubjectOwner = null;
  publishedSubjectHostName = null;
  invalidateNetboxFetch();
  if (state.mode !== "netbox") {
    setState({ netboxHostId: null });
    return;
  }
  setState({
    netboxHostId: null,
    snapshot: { kind: "netbox", phase: "empty", hostName: null },
  });
}

/** Width chosen by dragging or with the arrow keys on the docked resizer. */
export function setSidePanelDockedWidth(width: number): void {
  const width_ = clampWidth(width);
  if (width_ === state.dockedWidth) return;
  setState({ dockedWidth: width_ });
  if (widthTimer) clearTimeout(widthTimer);
  widthTimer = setTimeout(() => {
    widthTimer = null;
    void deps.setDockedWidth(width_).catch(() => {});
  }, WIDTH_PERSIST_DEBOUNCE_MS);
}

/** Flush a pending width write — the width is otherwise lost when the app
 *  closes inside the debounce window. Awaited by the main window's close
 *  handler, so the write lands before the process goes away. */
export async function flushSidePanelWidth(): Promise<void> {
  if (!widthTimer) return;
  clearTimeout(widthTimer);
  widthTimer = null;
  try {
    await deps.setDockedWidth(state.dockedWidth);
  } catch {
    // Best effort: a close is not worth failing.
  }
}

/** Route a message from the undocked window (or the shortcut) to its owner. */
export function applySidePanelAction(action: SidePanelAction): void {
  switch (action.type) {
    case "dock":
      void setPanelUndocked(false);
      return;
    case "close":
      closeSidePanel();
      return;
    case "mode":
      setSidePanelMode(action.mode);
      return;
    case "retry-netbox":
      retrySidePanelNetbox();
      return;
    case "refresh-netbox":
      refreshSidePanelNetbox();
      return;
    case "connect":
    case "event-filter":
    case "event-navigate":
    case "event-add-temporary":
    case "event-remove-temporary":
    case "files-navigate":
    case "files-toggle-directory":
    case "files-refresh":
    case "files-upload":
    case "files-download":
    case "files-cancel":
    case "switch":
    case "open-url":
    case "play":
    case "add":
    case "run":
      for (const listener of actionListeners) listener(action);
      return;
  }
}

/** Test seam: swap the IPC surface and reset the module-level state. */
export function __configureSidePanel(next: Partial<SidePanelDeps>): void {
  deps = { ...defaultDeps, ...next };
}

export function __resetSidePanel(): void {
  if (widthTimer) clearTimeout(widthTimer);
  widthTimer = null;
  deps = defaultDeps;
  listeners.clear();
  actionListeners.clear();
  lifecycle = Promise.resolve();
  lifecycleSeq = 0;
  windowOpen = false;
  persistedHome = false;
  requestedHome = null;
  netboxSeq = 0;
  netboxCache.clear();
  netboxInFlight = null;
  publishedNetboxOwner = null;
  publishedSubjectOwner = null;
  publishedSubjectHostName = null;
  state = initialState();
}
