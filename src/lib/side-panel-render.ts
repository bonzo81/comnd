/**
 * Side panel rendering — the one implementation both panel homes use.
 *
 * The docked panel lives inside the terminal view's sidebar and the undocked
 * panel lives in its own window; they render the same `SidePanelSnapshot`
 * through these functions, so the two cannot drift into different panels.
 *
 * Snapshots carry raw command data, never markup, which is why this module
 * escapes with the same helpers as the rest of the UI instead of trusting an
 * HTML string that crossed a window boundary.
 */

import { escAttr, escHtml } from "./format";
import { icons } from "./icons";
import { remoteChildPath } from "./remote-path";
import { renderReplayTemplate } from "./replay";
import { SidebarContent, wireExampleCopy, wireReferenceLink } from "./sidebar-content";
import type { FilesTreeBranch, FilesTransfer, SidePanelSnapshot } from "./side-panel";
import type {
  NetBoxLinkedInterface,
  NetBoxLinkedPeer,
  NetBoxLinkedSubnet,
  NetBoxLinkedVlan,
} from "./netbox-url";
import type { NetBoxDeviceSummary, ReplayCommand, SftpEntry } from "./tauri-api";
import { renderEventPanel } from "./terminal-event-panel";

export interface SidePanelHandlers {
  filesNavigate?: (sessionId: number, path: string) => void;
  filesToggleDirectory?: (sessionId: number, path: string) => void;
  filesRefresh?: (sessionId: number) => void;
  filesUpload?: (sessionId: number, path: string, folder?: boolean) => void;
  filesDownload?: (sessionId: number, path: string, name: string, folder?: boolean) => void;
  filesCancel?: (sessionId: number, transferId: string) => void;
  eventFilter?: (owner: string, query: string, ruleId?: string, checked?: boolean, queryId?: string) => void;
  eventNavigate?: (owner: string, target: string) => void;
  /** Add a session-only text match from the event panel. */
  eventAddTemporary?: (owner: string, text: string) => void;
  /** Remove one session-only match created from the event panel. */
  eventRemoveTemporary?: (owner: string, id: string) => void;
  /** Insert a saved replay command into the live session. */
  play: (command: ReplayCommand) => void;
  /** Open the save dialog for a new replay command. */
  add: () => void;
  /** Send a command from the detail pane's example list to the remote. */
  runExample: (command: string) => void;
  /** Fetch the NetBox summary again after a failed load. */
  retryNetbox: () => void;
  /** Force one fresh fetch of the device whose summary is on screen. */
  refreshNetbox: () => void;
  /** Open a session to a cabled peer that matches a Comnd host. */
  connect: (hostId: string) => void;
  /** Bring an already-live session to the front instead of connecting again. */
  switchSession: (sessionId: number) => void;
  /** Open a NetBox page through `openUrl`, never by navigating the WebView. */
  openLink: (url: string) => void;
}

type FilesSnapshot = Extract<SidePanelSnapshot, { kind: "files" }>;

const filesSnapshots = new WeakMap<HTMLElement, FilesSnapshot>();
const filesBindings = new WeakMap<HTMLElement, { snapshot: FilesSnapshot; handlers: SidePanelHandlers }>();
const filesActionRoots = new WeakSet<HTMLElement>();
const filesClickTimers = new WeakMap<HTMLElement, number>();
const FILES_DOUBLE_CLICK_MS = 500;

function cancelFilesClick(root: HTMLElement): void {
  const timer = filesClickTimers.get(root);
  if (timer !== undefined) window.clearTimeout(timer);
  filesClickTimers.delete(root);
}

function renderFilesEntries(
  entries: SftpEntry[],
  parentPath: string,
  snapshot: FilesSnapshot,
  nested = false,
  previous?: FilesSnapshot,
): string {
  const oldBranch = previous?.tree?.branches[parentPath];
  const opening = nested && previous?.sessionId === snapshot.sessionId &&
    (!oldBranch?.expanded || oldBranch.loading);
  return `<ul class="${nested ? "sftp-tree-children" : "sftp-tree"}${opening ? " is-opening" : ""}">${entries.map((entry) => {
    const path = remoteChildPath(parentPath, entry.name);
    const branch = snapshot.tree?.branches[path];
    const expanded = branch?.expanded ?? false;
    const loading = snapshot.loadingPath === path || Boolean(branch?.loading);
    const isCurrent = snapshot.directory.path === path;
    const download = entry.kind === "file" || entry.kind === "directory"
      ? `<button type="button" class="btn-icon files-download sftp-download" data-files-action="download"
          data-path="${escAttr(path)}" data-name="${escAttr(entry.name)}" data-folder="${entry.kind === "directory"}"
          aria-label="Download ${escAttr(entry.name)}" title="Download ${escAttr(entry.name)}"
          ${snapshot.transfer ? "disabled" : ""}>${icons.download}</button>`
      : "";

    if (entry.kind !== "directory") {
      return `<li class="sftp-node"><div class="sftp-row">
        <span class="sftp-entry sftp-entry--file" data-name="${escAttr(entry.name)}">
          ${icons.fileText}<span class="sftp-entry-name">${escHtml(entry.name)}</span>
        </span>${download}
      </div></li>`;
    }

    return `<li class="sftp-node">
      <div class="sftp-row">
        <button type="button" class="btn-icon sftp-disclosure" data-files-action="toggle-directory"
          data-path="${escAttr(path)}" aria-label="${expanded ? "Collapse" : "Expand"} ${escAttr(entry.name)}"
          aria-expanded="${expanded}">${icons.chevron}</button>
        <button type="button" class="sftp-entry sftp-entry--directory files-entry ${isCurrent ? "is-current" : ""} ${loading ? "is-loading" : ""}"
          data-files-action="navigate" data-path="${escAttr(path)}" data-name="${escAttr(entry.name)}"
          aria-expanded="${expanded}" aria-busy="${loading}"
          title="Double-click or press Enter to open"
          aria-description="Press Enter to open this folder, or Space to expand or collapse it."
          ${isCurrent ? 'aria-current="location"' : ""}>
          ${loading ? '<span class="tii-spinner" aria-hidden="true"></span>' : icons.folder}<span class="sftp-entry-name">${escHtml(entry.name)}</span>
        </button>${download}
      </div>
      ${expanded ? renderFilesBranch(path, branch, snapshot, previous) : ""}
    </li>`;
  }).join("")}</ul>`;
}

function renderFilesBranch(
  path: string, branch: FilesTreeBranch | undefined, snapshot: FilesSnapshot, previous?: FilesSnapshot,
): string {
  if (branch?.loading) {
    return `<ul class="sftp-tree-children"><li class="sftp-tree-message" role="status">Loading folder…</li></ul>`;
  }
  if (branch?.error) {
    return `<ul class="sftp-tree-children"><li class="sftp-tree-message" role="alert">
      <span>${escHtml(branch.error)}</span>
      <button type="button" class="btn-text sftp-tree-retry" data-files-action="toggle-directory"
        data-path="${escAttr(path)}">Retry</button>
    </li></ul>`;
  }
  if (!branch?.entries?.length) {
    return `<ul class="sftp-tree-children"><li class="sftp-tree-message">Folder is empty</li></ul>`;
  }
  return renderFilesEntries(branch.entries, path, snapshot, true, previous);
}

function updateFilesTransfer(root: HTMLElement, transfer: FilesTransfer): boolean {
  const section = root.querySelector(".sftp-transfer");
  const label = section?.querySelector<HTMLElement>(".files-transfer-label");
  const current = section?.querySelector<HTMLElement>(".files-transfer-current");
  const progress = section?.querySelector<HTMLProgressElement>(".files-transfer-progress");
  const cancel = section?.querySelector<HTMLButtonElement>(".files-cancel");
  if (!label || !current || !progress || !cancel) return false;

  label.textContent = `${transfer.direction === "upload" ? "Uploading" : "Downloading"} ${transfer.name}`;
  current.textContent = transfer.current ?? "";
  current.hidden = !transfer.current;
  if (transfer.total > 0) {
    progress.value = transfer.transferred;
    progress.max = transfer.total;
  } else {
    progress.removeAttribute("value");
    progress.removeAttribute("max");
  }
  cancel.disabled = !transfer.cancellable || transfer.cancelling;
  cancel.textContent = transfer.cancelling ? "Cancelling..." : "Cancel";
  return true;
}

function filesPanelMarkup(): string {
  return `<section class="sftp-panel" aria-label="Remote files">
    <header class="sftp-header">
      <h2 class="sftp-title">Remote files</h2>
      <div class="sftp-header-actions">
        <button type="button" class="btn-icon files-refresh" data-files-action="refresh"
          aria-label="Refresh folder" title="Refresh folder">${icons.refresh}</button>
      </div>
    </header>
    <div class="sftp-upload-actions">
      <button type="button" class="btn-secondary btn-small files-upload" data-files-action="upload-file">
        ${icons.fileText}<span>Upload file</span>
      </button>
      <button type="button" class="btn-secondary btn-small files-upload-folder" data-files-action="upload-folder">
        ${icons.folder}<span>Upload folder</span>
      </button>
    </div>
    <p class="sftp-navigation-error" role="alert" hidden></p>
    <div class="sftp-transfer-slot"></div>
    <div class="sftp-browser">
      <div class="sftp-location"><code class="sftp-location-path"></code></div>
      <button type="button" class="btn-icon files-parent" data-files-action="parent"
        aria-label="Go to parent folder" title="Go to parent folder">${icons.folderUp}</button>
      <nav class="sftp-tree-nav" aria-label="Remote filesystem"></nav>
    </div>
  </section>`;
}

function filesTransferMarkup(transfer: FilesTransfer): string {
  return `<section class="sftp-transfer" aria-label="File transfer">
    <div class="sftp-transfer-heading">
      <p class="files-transfer-label">${transfer.direction === "upload" ? "Uploading" : "Downloading"} ${escHtml(transfer.name)}</p>
      <button type="button" class="btn-text files-cancel" data-files-action="cancel"
        ${!transfer.cancellable || transfer.cancelling ? "disabled" : ""}>
        ${transfer.cancelling ? "Cancelling..." : "Cancel"}
      </button>
    </div>
    <p class="files-transfer-current" ${transfer.current ? "" : "hidden"}>${escHtml(transfer.current ?? "")}</p>
    <progress class="files-transfer-progress" aria-label="File transfer progress"
      ${transfer.total > 0 ? `value="${transfer.transferred}" max="${transfer.total}"` : ""}></progress>
  </section>`;
}

function renderFilesTree(snapshot: FilesSnapshot, previous?: FilesSnapshot): string {
  const tree = snapshot.tree;
  const rootPath = tree?.rootPath ?? snapshot.directory.path;
  const entries = tree?.branches[rootPath]?.entries ?? snapshot.directory.entries;
  return entries.length
    ? renderFilesEntries(entries, rootPath, snapshot, false, previous)
    : `<p class="sftp-empty">This folder is empty.</p>`;
}

function handleFilesAction(root: HTMLElement, event: MouseEvent | KeyboardEvent): void {
  if (!(event.target instanceof Element)) return;
  const button = event.target.closest<HTMLElement>("[data-files-action]");
  const binding = filesBindings.get(root);
  if (!button || !binding || !root.contains(button)) return;

  const { snapshot, handlers } = binding;
  const sessionId = snapshot.sessionId;
  const path = button.dataset.path;
  if (event instanceof KeyboardEvent) {
    if (button.dataset.filesAction !== "navigate") return;
    if (event.key === " ") {
      cancelFilesClick(root);
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    cancelFilesClick(root);
    if (path && !event.repeat) handlers.filesNavigate?.(sessionId, path);
    return;
  }
  cancelFilesClick(root);
  if (event.type === "dblclick") {
    if (button.dataset.filesAction === "navigate" && path) handlers.filesNavigate?.(sessionId, path);
    return;
  }
  switch (button.dataset.filesAction) {
    case "parent":
      handlers.filesNavigate?.(sessionId, `${snapshot.directory.path}/..`);
      break;
    case "refresh":
      handlers.filesRefresh?.(sessionId);
      break;
    case "upload-file":
      handlers.filesUpload?.(sessionId, snapshot.directory.path);
      break;
    case "upload-folder":
      handlers.filesUpload?.(sessionId, snapshot.directory.path, true);
      break;
    case "toggle-directory":
      if (path) handlers.filesToggleDirectory?.(sessionId, path);
      break;
    case "navigate":
      if (path && event.detail === 0) handlers.filesToggleDirectory?.(sessionId, path);
      else if (path && event.detail === 1) {
        filesClickTimers.set(root, window.setTimeout(() => {
          filesClickTimers.delete(root);
          const current = filesBindings.get(root);
          if (root.isConnected && current?.snapshot.sessionId === sessionId &&
              current.snapshot.directory.path === snapshot.directory.path) {
            current.handlers.filesToggleDirectory?.(sessionId, path);
          }
        }, FILES_DOUBLE_CLICK_MS));
      }
      break;
    case "download":
      if (path && button.dataset.name) {
        handlers.filesDownload?.(sessionId, path, button.dataset.name, button.dataset.folder === "true");
      }
      break;
    case "cancel":
      if (snapshot.transfer) handlers.filesCancel?.(sessionId, snapshot.transfer.id);
      break;
  }
}

function renderFilesPanel(root: HTMLElement, snapshot: FilesSnapshot, handlers: SidePanelHandlers): void {
  const previous = filesSnapshots.get(root);
  if (previous?.sessionId !== snapshot.sessionId ||
      previous.directory.path !== snapshot.directory.path || snapshot.loadingPath) {
    cancelFilesClick(root);
  }
  if (!previous || previous.sessionId !== snapshot.sessionId || !root.querySelector(".sftp-panel")) {
    root.innerHTML = filesPanelMarkup();
  }
  if (!filesActionRoots.has(root)) {
    root.addEventListener("click", (event) => handleFilesAction(root, event));
    root.addEventListener("dblclick", (event) => handleFilesAction(root, event));
    root.addEventListener("keydown", (event) => handleFilesAction(root, event));
    filesActionRoots.add(root);
  }

  filesBindings.set(root, { snapshot, handlers });
  root.querySelector<HTMLElement>(".sftp-location-path")!.textContent = snapshot.directory.path;
  const error = root.querySelector<HTMLElement>(".sftp-navigation-error")!;
  error.textContent = snapshot.error ?? "";
  error.hidden = !snapshot.error;
  root.querySelector<HTMLButtonElement>(".files-upload")!.disabled = Boolean(snapshot.transfer);
  root.querySelector<HTMLButtonElement>(".files-upload-folder")!.disabled = Boolean(snapshot.transfer);

  if (!previous || previous.sessionId !== snapshot.sessionId ||
      previous.directory !== snapshot.directory || previous.tree !== snapshot.tree ||
      previous.loadingPath !== snapshot.loadingPath) {
    const tree = root.querySelector<HTMLElement>(".sftp-tree-nav")!;
    const focused = document.activeElement;
    const restoreFocus = focused instanceof HTMLButtonElement && tree.contains(focused);
    tree.innerHTML = renderFilesTree(snapshot, previous);
    if (restoreFocus) {
      const target = Array.from(tree.querySelectorAll<HTMLButtonElement>("[data-files-action]"))
        .find((button) => button.dataset.filesAction === focused.dataset.filesAction &&
          button.dataset.path === focused.dataset.path);
      (target ?? root.querySelector<HTMLButtonElement>(".files-parent"))?.focus({ preventScroll: true });
    }
  }
  root.querySelectorAll<HTMLButtonElement>(".files-download").forEach((button) => {
    button.disabled = Boolean(snapshot.transfer);
  });

  if (previous?.transfer?.id !== snapshot.transfer?.id) {
    root.querySelector<HTMLElement>(".sftp-transfer-slot")!.innerHTML =
      snapshot.transfer ? filesTransferMarkup(snapshot.transfer) : "";
  } else if (snapshot.transfer) {
    updateFilesTransfer(root, snapshot.transfer);
  }
  filesSnapshots.set(root, snapshot);
}

const sidebarContent = new SidebarContent();

/**
 * Render `snapshot` into `root`, replacing its content, and wire the
 * interactions it contains. Interactions are wired after insertion because the
 * detail pane's markup is a string produced by SidebarContent.
 */
export function renderSidePanel(
  root: HTMLElement,
  snapshot: SidePanelSnapshot,
  handlers: SidePanelHandlers,
): void {
  if (snapshot.kind === "files") {
    renderFilesPanel(root, snapshot, handlers);
    return;
  }
  cancelFilesClick(root);
  filesSnapshots.delete(root);
  filesBindings.delete(root);
  if (snapshot.kind === "events") {
    renderEventPanel(root, snapshot, handlers);
    return;
  }
  if (snapshot.kind === "detail") {
    root.innerHTML = sidebarContent.render(snapshot.command, snapshot.referenceUrl);
    root.querySelectorAll<HTMLElement>(".example-item").forEach((el) => {
      el.addEventListener("click", () => {
        const command = el.dataset.command;
        if (command) handlers.runExample(command);
      });
    });
    wireExampleCopy(root);
    wireReferenceLink(root);
    return;
  }

  if (snapshot.kind === "replay") {
    root.innerHTML = replayMarkup(snapshot.items, snapshot.platform);
    root.querySelector(".replay-add")?.addEventListener("click", () => handlers.add());
    root.querySelectorAll<HTMLButtonElement>(".replay-play").forEach((btn) => {
      btn.addEventListener("click", () => {
        const command = snapshot.items.find((c) => c.id === btn.dataset.id);
        if (command) handlers.play(command);
      });
    });
    return;
  }

  if (snapshot.kind === "netbox") {
    root.innerHTML = netboxMarkup(snapshot);
    root.querySelector(".nbd-retry")?.addEventListener("click", () => handlers.retryNetbox());
    root.querySelector(".nbd-refresh")?.addEventListener("click", () => handlers.refreshNetbox());
    root.querySelectorAll<HTMLButtonElement>(".nbd-connect").forEach((button) => {
      button.addEventListener("click", () => {
        const hostId = button.dataset.hostId;
        if (hostId) handlers.connect(hostId);
      });
    });
    root.querySelectorAll<HTMLButtonElement>(".nbd-switch").forEach((button) => {
      button.addEventListener("click", () => {
        const sessionId = Number(button.dataset.sessionId);
        if (Number.isInteger(sessionId)) handlers.switchSession(sessionId);
      });
    });
    root.querySelectorAll<HTMLButtonElement>(".nbd-link").forEach((button) => {
      button.addEventListener("click", () => {
        const url = button.dataset.url;
        if (url) handlers.openLink(url);
      });
    });
    return;
  }

  root.innerHTML = `<p class="sb-placeholder">${escHtml(snapshot.text)}</p>`;
}

/**
 * The replay list groups by the host's platform, falling back to every saved
 * command when the host has none of its own, so a freshly connected device
 * never shows an empty pane next to a non-empty store.
 */
type NetboxSnapshot = Extract<SidePanelSnapshot, { kind: "netbox" }>;

/**
 * The NetBox tab's pane: identity and status, the device facts, interface
 * addresses grouped by interface, VLANs grouped by VLAN group, the deduped
 * subnet list and the cabled peers (resolved against Comnd's hosts upstream).
 * A loading snapshot replaces the values before every fetch, so the error state
 * never sits below stale device facts.
 */
function netboxMarkup(snapshot: NetboxSnapshot): string {
  if (snapshot.phase === "empty") {
    const text = snapshot.hostName
      ? `NetBox details are not available for ${snapshot.hostName}.`
      : "No active session. Open a session to see NetBox device details.";
    return `
      <div class="nbd nbd-empty">
        <p class="sb-placeholder">${escHtml(text)}</p>
      </div>
    `;
  }

  if (snapshot.phase === "loading") {
    return `
      <div class="nbd nbd-loading" role="status" aria-live="polite">
        <p class="sb-placeholder">Loading NetBox device details…</p>
      </div>
    `;
  }

  if (snapshot.phase === "error") {
    return `
      <div class="nbd nbd-error" role="alert">
        <p class="nbd-error-text">${escHtml(snapshot.message)}</p>
        <button type="button" class="btn-primary btn-small nbd-retry">Retry</button>
      </div>
    `;
  }

  const summary = snapshot.summary;
  const facts: string[] = [];
  if (summary.device_type) {
    facts.push(netboxFact("Device type", summary.device_type, summary.device_type_url));
  }
  if (summary.site) facts.push(netboxFact("Site", summary.site, summary.site_url));
  if (summary.location) {
    facts.push(netboxFact("Location", summary.location, summary.location_url));
  }
  const rack = rackText(summary);
  if (rack) facts.push(netboxFact("Rack / U", rack, summary.rack_url));
  if (summary.primary_ip) facts.push(netboxFact("Primary IP", summary.primary_ip));

  const interfaces =
    summary.interfaces.length > 0
      ? summary.interfaces.map(interfaceMarkup).join("")
      : `<p class="sb-placeholder">No interface addresses.</p>`;

  return `
    <div class="nbd">
      <div class="nbd-band">
        <div class="nbd-identity">
          <h3 class="nbd-name">${netboxLink(summary.name, summary.url, `Open device ${summary.name} in NetBox`)}</h3>
          ${summary.status_label
            ? `<span class="nbd-status" data-status="${escHtml(summary.status)}">${escHtml(summary.status_label)}</span>`
            : ""}
        </div>
        ${tagMarkup(summary.tags)}
        <button type="button" class="btn-secondary btn-small nbd-refresh" aria-label="Refresh NetBox device details">Refresh</button>
      </div>
      ${facts.length > 0 ? `<dl class="nbd-facts">${facts.join("")}</dl>` : ""}
      <section class="nbd-section" aria-label="Interfaces">
        <h4 class="nbd-section-label">Interfaces</h4>
        ${interfaces}
      </section>
      <section class="nbd-section" aria-label="VLANs">
        <h4 class="nbd-section-label">VLANs</h4>
        ${vlanMarkup(summary.vlans)}
      </section>
      <section class="nbd-section" aria-label="Subnets">
        <h4 class="nbd-section-label">Subnets</h4>
        ${subnetMarkup(summary.subnets)}
      </section>
      <section class="nbd-section" aria-label="Connected devices">
        <h4 class="nbd-section-label">Connected devices</h4>
        ${peerMarkup(summary.peers)}
      </section>
    </div>
  `;
}

/**
 * A link button, or escaped plain text when no URL is available. The control
 * is a button so the WebView can never navigate away from the app; `openUrl`
 * is the only external-navigation route.
 */
function netboxLink(text: string, url: string | null, accessibleName: string): string {
  if (!url) return escHtml(text);
  return `<button type="button" class="nbd-link" data-url="${escAttr(url)}" aria-label="${escAttr(accessibleName)}">${escHtml(text)}</button>`;
}

function netboxFact(key: string, value: string, url: string | null = null): string {
  return `<div class="nbd-fact"><dt>${escHtml(key)}</dt><dd>${netboxLink(value, url, `Open ${key} ${value} in NetBox`)}</dd></div>`;
}

/** NetBox tags as the same pill the host rows use; an empty list renders nothing. */
function tagMarkup(tags: readonly string[]): string {
  if (tags.length === 0) return "";
  return `<ul class="nbd-tags" aria-label="Tags">${tags
    .map((tag) => `<li class="hs-tag">${escHtml(tag)}</li>`)
    .join("")}</ul>`;
}

/** "rack-1 · U12 · front"; a missing rack or position simply drops that part. */
function rackText(summary: NetBoxDeviceSummary): string | null {
  const parts: string[] = [];
  if (summary.rack) parts.push(summary.rack);
  if (summary.position != null) {
    const position = Number.isInteger(summary.position)
      ? String(summary.position)
      : summary.position.toFixed(1);
    parts.push(`U${position}`);
  }
  if (summary.face) parts.push(summary.face);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function interfaceMarkup(iface: NetBoxLinkedInterface): string {
  const addresses = iface.addresses
    .map(
      (address) => `
        <li class="nbd-address">${escHtml(address.address)}${address.vrf
          ? `<span class="nbd-vrf">${escHtml(address.vrf)}</span>`
          : ""}</li>`,
    )
    .join("");
  return `
    <div class="nbd-iface" data-interface-id="${iface.id}">
      <div class="nbd-iface-name">${netboxLink(iface.name, iface.url, `Open interface ${iface.name} in NetBox`)}</div>
      <ul class="nbd-addresses">${addresses}</ul>
    </div>
  `;
}

/** VLANs grouped by their VLAN group id, labelled with the group name. */
function vlanMarkup(vlans: NetBoxLinkedVlan[]): string {
  if (vlans.length === 0) return `<p class="sb-placeholder">No VLANs.</p>`;
  // Names are only unique within a scope, so the id is the key. Two groups
  // that happen to share a name stay two sections.
  const groups = new Map<string, { label: string; vlans: NetBoxLinkedVlan[] }>();
  for (const vlan of vlans) {
    const key = vlan.group_id != null ? `id:${vlan.group_id}` : "none";
    const entry = groups.get(key) ?? { label: vlan.group ?? "No group", vlans: [] };
    entry.vlans.push(vlan);
    groups.set(key, entry);
  }
  const markup = [...groups.values()]
    .map(
      ({ label, vlans: items }) => `
      <div class="nbd-vlan-group">
        <div class="nbd-vlan-group-name">${escHtml(label)}</div>
        <ul class="nbd-vlans">
          ${items
            .map(
              (vlan) => `
            <li class="nbd-vlan" data-vlan-id="${vlan.id}">
              <span class="nbd-vlan-vid">${vlan.vid}</span>
              <span class="nbd-vlan-name">${netboxLink(vlan.name, vlan.url, `Open VLAN ${vlan.name} in NetBox`)}</span>
            </li>`,
            )
            .join("")}
        </ul>
      </div>`,
    )
    .join("");
  return `<div class="nbd-vlan-groups">${markup}</div>`;
}

/** One list: both sources are already deduplicated by prefix id. */
function subnetMarkup(subnets: NetBoxLinkedSubnet[]): string {
  if (subnets.length === 0) return `<p class="sb-placeholder">No subnets.</p>`;
  return `
    <ul class="nbd-subnets">
      ${subnets
        .map(
          (subnet) => `
        <li class="nbd-subnet" data-subnet-id="${subnet.id}">
          <span class="nbd-subnet-prefix">${netboxLink(subnet.prefix, subnet.url, `Open prefix ${subnet.prefix} in NetBox`)}</span>
          ${subnet.vrf ? `<span class="nbd-vrf">${escHtml(subnet.vrf)}</span>` : ""}
        </li>`,
        )
        .join("")}
    </ul>
  `;
}

/**
 * Peers always link to their NetBox page when a base URL is configured. A
 * matched host with a live session shows Switch (that exact tab); a matched
 * host without one shows Connect; an unmatched peer is plain text apart from
 * its link. Both homes receive the already-resolved values.
 */
function peerMarkup(peers: NetBoxLinkedPeer[]): string {
  if (peers.length === 0) return `<p class="sb-placeholder">No connected devices.</p>`;
  return `
    <ul class="nbd-peers">
      ${peers
        .map(
          (peer) => `
        <li class="nbd-peer" data-peer-id="${peer.netbox_id}">
          <span class="nbd-peer-name">${netboxLink(peer.name, peer.url, `Open device ${peer.name} in NetBox`)}</span>
          ${peerActionMarkup(peer)}
        </li>`,
        )
        .join("")}
    </ul>
  `;
}

function peerActionMarkup(peer: NetBoxLinkedPeer): string {
  if (peer.sessionId != null) {
    const label = peer.sessionLabel ?? peer.label ?? peer.name;
    return `<button type="button" class="btn-secondary btn-small nbd-switch" data-session-id="${peer.sessionId}" aria-label="Switch to ${escAttr(label)}">Switch</button>`;
  }
  if (!peer.hostId) return "";
  return `<button type="button" class="btn-secondary btn-small nbd-connect" data-host-id="${escAttr(peer.hostId)}" aria-label="Connect to ${escAttr(peer.label ?? peer.name)}">Connect</button>`;
}

function replayMarkup(items: ReplayCommand[], platform: string): string {
  const forPlatform = items.filter((c) => c.platform === platform);
  const shown = forPlatform.length > 0 ? forPlatform : items;
  const list = shown
    .map(
      (c) => `
        <div class="replay-item" data-id="${escHtml(c.id)}">
          <code class="replay-cmd">${renderReplayTemplate(c.command)}</code>
          <div class="replay-actions">
            <button class="btn-text replay-play" data-id="${escHtml(c.id)}" title="Play into terminal" aria-label="Play command into terminal">${icons.play}<span>Play</span></button>
          </div>
        </div>`,
    )
    .join("");

  return `
    <div class="replay-panel">
      <div class="replay-panel-head">
        ${forPlatform.length === 0 && items.length > 0 ? `<p class="sb-placeholder">No commands for this platform — showing all</p>` : ""}
        <button class="btn-text replay-add" title="Add command manually">+ Add command</button>
      </div>
      ${items.length === 0
        ? `<p class="sb-placeholder">No saved commands yet. Select text in the terminal, right-click → <strong>Add to Command Replay</strong>.</p>`
        : `<div class="replay-list">${list}</div>`}
    </div>
  `;
}
