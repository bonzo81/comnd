/**
 * Tauri API — typed wrappers for all Tauri invoke() calls
 * Single source of truth for frontend ↔ backend IPC.
 */

import { invoke } from "@tauri-apps/api/core";

// ─── Types ──────────────────────────────────────────────────────────

export type CredentialSource =
  | { type: "password" }
  | { type: "ssh_key"; key_path: string }
  | { type: "agent"; identity: string | null }
  | { type: "secret_ref"; provider: string; reference: string; label: string | null };

export interface Host {
  id: string;
  display_name: string;
  hostname: string;
  port: number;
  username: string;
  credential?: CredentialSource;
  platform: string;
  os_version: string | null;
  highlight_profile: string | null;
  notes: string | null;
  last_connected: string | null;
  created_at: string;
  sort_order: number;
  tags: string[];
  group_id: string | null;
  /** Per-host opt-in for legacy SSH algorithms (issue #255, ADR 026). */
  legacy_ssh: LegacySshAlgorithms;
  /** Host source integration that materialized this host ("netbox"), null for user hosts. */
  source?: string | null;
  /** Virtual-chassis member count for a NetBox host, shown in the nav tooltip. */
  netbox_chassis_member_count?: number | null;
  /** Virtual-chassis name for a NetBox host, shown in the nav tooltip. */
  netbox_chassis_name?: string | null;
  /** NetBox device name for a NetBox host, independent of a chassis display name. */
  netbox_device_name?: string | null;
  /** Names of the host's virtual-chassis members, in VC position order. */
  netbox_chassis_members?: string[] | null;
  /** Host id of the chassis host a NetBox member is nested beneath. */
  parent_host_id?: string | null;
  /** Transient connection target carried from an ssh:// link; never persisted. */
  link_target?: SshLinkTarget | null;
}

/** Transient target from a validated ssh:// link (issue #358). */
export interface SshLinkTarget {
  hostname: string;
  port: number;
  username: string | null;
}

/** Legacy SSH algorithm families offered after russh's modern defaults. */
export interface LegacySshAlgorithms {
  kex: boolean;
  group1: boolean;
  mac: boolean;
  cipher: boolean;
}

export interface HostGroup {
  id: string;
  name: string;
  parent_id: string | null;
  sort_order: number;
  color: string | null;
  icon: string | null;
  created_at: string;
}

export interface PlatformIndex {
  id: string;
  name: string;
  description: string;
  reference_url: string;
  versions: string[];
  prompt_patterns: Record<string, string>;
  secret_prompt_patterns?: string[];
  default_mode: string;
  negation_prefix?: string | null;
  /** Commands that may precede other commands (sudo, tmsh). Keyed by prefix word. */
  prefix_commands?: Record<string, PrefixCommand>;
}

export interface PrefixCommand {
  /** Modes whose commands become matchable after the prefix is stripped. */
  unlocks: string[];
  /** Flags before the inner command that take a value to skip (e.g. sudo's `-u`). */
  skip_flag_value?: string[];
}

export interface Command {
  name: string;
  syntax: string;
  description: string;
  category: string;
  mode: string;
  aliases: string[];
  examples: CommandExample[];
  versions: CommandVersions;
  tags: string[];
  tokens?: CommandToken[];
  order?: CommandOrder;
  negatable?: boolean;
  /** Provenance (docs/10): "custom" when from the user KB layer; absent for bundled. */
  source?: string;
  /** True when this command replaced a bundled command with the same name. */
  overrides?: boolean;
  /**
   * True when the user disabled this command from suggestions (`_disabled.yaml`).
   * Only the browse query (`getAllKbCommands`) returns these entries; `queryKb`
   * excludes them. Absent means enabled.
   */
  disabled?: boolean;
}

export interface CommandExample {
  command: string;
  description: string;
}

export interface CommandVersions {
  introduced: string | null;
  deprecated: string | null;
  notes: string | null;
}

export type CommandOrder = "fixed" | "flags-anywhere" | "free";

export type CommandToken =
  | { lit: string; optional?: boolean }
  | { choice: string[]; optional?: boolean; repeatable?: boolean; descriptions?: Record<string, string> }
  | { var: string; description?: string; type?: VarType; source?: VarSource; optional?: boolean; values?: string[]; min?: number; max?: number }
  | { pipe: boolean; filters?: PipeFilter[]; optional?: boolean; repeatable?: boolean };

export type VarType = "free" | "enumerable" | "numeric" | "choice";
export type VarSource = "none" | "device" | "kb";

export interface PipeFilter {
  lit: string;
  var?: string;
  type?: VarType;
}

// ─── KB Commands ────────────────────────────────────────────────────

export async function queryKb(platform: string): Promise<Command[]> {
  return invoke<Command[]>("query_kb", { platform });
}

export async function loadPlatformIndex(
  platform: string,
): Promise<PlatformIndex> {
  return invoke<PlatformIndex>("load_platform_index", { platform });
}

export interface KbValidationIssue {
  command: string;
  severity: "error" | "warning";
  message: string;
}

export async function validateKb(
  platform: string,
): Promise<KbValidationIssue[]> {
  return invoke<KbValidationIssue[]>("validate_kb", { platform });
}

// ─── Host Commands ──────────────────────────────────────────────────

export async function getHosts(): Promise<Host[]> {
  return invoke<Host[]>("get_hosts");
}

export async function saveHost(host: Partial<Host>): Promise<Host> {
  return invoke<Host>("save_host", { host });
}

export async function deleteHost(id: string): Promise<void> {
  return invoke<void>("delete_host", { id });
}

export async function touchHost(id: string): Promise<void> {
  return invoke<void>("touch_host", { id });
}

// ─── Host Group Commands ─────────────────────────────────────────────

export async function getHostGroups(): Promise<HostGroup[]> {
  return invoke<HostGroup[]>("get_host_groups");
}

export async function saveHostGroup(
  id: string | null,
  name: string,
  parentId: string | null,
  color: string | null,
  icon: string | null,
): Promise<HostGroup> {
  return invoke<HostGroup>("save_host_group", { id, name, parentId, color, icon });
}

export async function moveHostGroup(
  id: string,
  newParent: string | null,
  sortOrder: number,
): Promise<HostGroup> {
  return invoke<HostGroup>("move_host_group", { id, newParent, sortOrder });
}

export async function deleteHostGroup(id: string): Promise<void> {
  return invoke<void>("delete_host_group", { id });
}

// ─── Credential Commands ────────────────────────────────────────────

export async function saveCredential(
  hostId: string,
  password: string,
): Promise<void> {
  return invoke<void>("save_credential", { hostId, password });
}

export async function hasCredential(
  hostId: string,
): Promise<boolean> {
  return invoke<boolean>("has_credential", { hostId });
}

// ─── Secret Provider Commands (chunks 6–7) ─────────────────────────

export type ProviderStatus =
  | { kind: "ready" }
  | { kind: "not_installed"; message: string }
  | { kind: "auth_expired"; action: string }
  | { kind: "error"; message: string };

export interface ProviderInfo {
  id: string;
  status: ProviderStatus;
  /** Provider can enumerate credentials — browse UI available (chunk 15). */
  can_list: boolean;
}

/** One credential a provider can enumerate (browse UI, chunk 15). */
export interface CredentialItem {
  /** Provider-specific reference — what resolve() takes. */
  id: string;
  label: string;
  username?: string;
}

export interface ProviderState {
  enabled: boolean;
  has_secret: boolean;
}

export async function listProviders(): Promise<ProviderInfo[]> {
  return invoke<ProviderInfo[]>("list_providers");
}

/** Validate a secret-manager reference; resolves to the item's display label. */
export async function testRef(provider: string, reference: string): Promise<string> {
  return invoke<string>("test_ref", { provider, reference });
}

/** Enumerate a provider's credentials for the browse UI (chunk 15). */
export async function listCredentials(provider: string): Promise<CredentialItem[]> {
  return invoke<CredentialItem[]>("list_credentials", { provider });
}

export async function getProviderState(
  provider: string,
): Promise<ProviderState> {
  return invoke<ProviderState>("get_provider_state", { provider });
}

export async function saveProviderConfig(
  provider: string,
  config: Record<string, unknown>,
): Promise<void> {
  return invoke<void>("save_provider_config", { provider, config });
}

export async function saveProviderSecret(
  provider: string,
  secret: string | null,
): Promise<void> {
  return invoke<void>("save_provider_secret", { provider, secret });
}

// ─── SSH Agent Commands ─────────────────────────────────────────────

export interface AgentIdentity {
  /** SHA-256 fingerprint, base64 no-pad. */
  fingerprint: string;
  algorithm: string;
}

export async function agentListIdentities(): Promise<AgentIdentity[]> {
  return invoke<AgentIdentity[]>("agent_list_identities");
}

// ─── SSH Commands ───────────────────────────────────────────────────

export async function sshConnect(params: {
  hostId: string;
  cols: number;
  rows: number;
  sessionId: number;
  linkTarget?: SshLinkTarget | null;
}): Promise<void> {
  return invoke<void>("ssh_connect", {
    hostId: params.hostId,
    cols: params.cols,
    rows: params.rows,
    sessionId: params.sessionId,
    linkTarget: params.linkTarget ?? null,
  });
}

export async function sshSend(sessionId: number, data: string): Promise<void> {
  return invoke<void>("ssh_send", { sessionId, data });
}

export async function sshDisconnect(sessionId: number): Promise<void> {
  return invoke<void>("ssh_disconnect", { sessionId });
}

/** Answer a pending interactive auth round (issue #12). Answers go
 * straight to the backend auth loop — never logged or persisted. */
export async function sshAuthRespond(sessionId: number, responses: string[]): Promise<void> {
  return invoke<void>("ssh_auth_respond", { sessionId, responses });
}

export async function sshResize(sessionId: number, cols: number, rows: number): Promise<void> {
  return invoke<void>("ssh_resize", { sessionId, cols, rows });
}

export interface SftpEntry {
  name: string;
  kind: "directory" | "file" | "symlink" | "other";
  size: number | null;
}

export interface SftpDirectory {
  path: string;
  entries: SftpEntry[];
}

export async function sftpList(sessionId: number, path: string | null): Promise<SftpDirectory> {
  return invoke<SftpDirectory>("sftp_list", { sessionId, path });
}

export type SftpDirection = "upload" | "download";
export interface SftpTransferArgs {
  transferId: string;
  sessionId: number;
  direction: SftpDirection;
  localPath: string;
  remotePath: string;
  overwrite: boolean;
}

export async function sftpDestinationExists(args: Omit<SftpTransferArgs, "transferId" | "overwrite">): Promise<boolean> {
  return invoke<boolean>("sftp_destination_exists", args);
}

export async function sftpTransfer(args: SftpTransferArgs): Promise<void> {
  return invoke<void>("sftp_transfer", { request: args });
}

export async function sftpCancel(transferId: string, waitForRegistration = false): Promise<void> {
  return invoke<void>("sftp_cancel", { transferId, waitForRegistration });
}

export async function sftpLocalList(path: string): Promise<SftpEntry[]> {
  return invoke<SftpEntry[]>("sftp_local_list", { path });
}

export async function sftpListFolder(sessionId: number, path: string): Promise<SftpDirectory> {
  return invoke<SftpDirectory>("sftp_list_folder", { sessionId, path });
}

export async function sftpFolderDestination(args: {
  sessionId: number; direction: SftpDirection; localPath: string; remotePath: string; create: boolean;
}): Promise<"missing" | "directory" | "other"> {
  return invoke("sftp_folder_destination", args);
}

/** Answer a pending first-seen host-key (TOFU) confirmation dialog. */
export async function tofuRespond(sessionId: number, accept: boolean): Promise<void> {
  return invoke<void>("tofu_respond", { sessionId, accept });
}

export async function openUrl(url: string): Promise<void> {
  return invoke<void>("open_url_cmd", { url });
}

/**
 * Whether the app was launched from an AppImage (`$APPIMAGE` set). Only
 * meaningful on Linux; used to decide if the in-app updater can install
 * (ADR-022).
 */
export async function isRunningAsAppImage(): Promise<boolean> {
  return invoke<boolean>("running_as_appimage");
}

// ─── Config Commands ────────────────────────────────────────────────

export interface AppConfig {
  llm_api_format: string;
  llm_base_url: string;
  llm_model: string;
  llm_api_key: string | null;
  llm_context_length: number;
  log_level: string;
  log_max_size_mb: number;
  log_file_path: string | null;
  max_sessions: number;
  /** "ask" | "allow" | "focus" — connect to an already-connected host. */
  duplicate_session_policy: string;
  session_logging: boolean;
  session_log_timestamps: boolean;
  session_log_dir: string | null;
  /** Reconnect a session that dropped for a network reason (issue #329). */
  auto_reconnect: boolean;
  /** Opt-in OS handler for ssh:// links (issue #358). */
  ssh_link_handler: boolean;
  /** Ask before connecting from an incoming ssh:// link (issue #358). */
  confirm_ssh_link: boolean;
  /** User shortcut overrides (docs/specs/11): action id -> canonical combo. */
  shortcuts?: Record<string, string>;
  /** Side panel home and geometry (docs/plans/066). */
  panel?: PanelConfig;
  terminal_events?: import("./terminal-event-rules").TerminalEventConfig;
}

export async function setTerminalEvents(events: import("./terminal-event-rules").TerminalEventConfig): Promise<void> {
  return invoke<void>("set_terminal_events", { events });
}

export async function getAppConfig(): Promise<AppConfig> {
  return invoke<AppConfig>("get_app_config");
}

export async function getLogLevel(): Promise<string> {
  return invoke<string>("get_log_level");
}

export async function setLogLevel(level: string): Promise<void> {
  return invoke<void>("set_log_level", { level });
}

export async function setLogMaxSize(maxMb: number): Promise<void> {
  return invoke<void>("set_log_max_size", { maxMb });
}

export async function setMaxSessions(max: number): Promise<void> {
  return invoke<void>("set_max_sessions", { max });
}

/** Persist the duplicate-session policy ("ask" | "allow" | "focus"). */
export async function setDuplicateSessionPolicy(policy: string): Promise<void> {
  return invoke<void>("set_duplicate_session_policy", { policy });
}

/** Replace all user shortcut overrides (docs/specs/11). Empty map = defaults. */
export async function setShortcutOverrides(overrides: Record<string, string>): Promise<void> {
  return invoke<void>("set_shortcuts", { overrides });
}

export async function getSessionLogDir(): Promise<string> {
  return invoke<string>("get_session_log_dir");
}

export async function setSessionLogging(enabled: boolean): Promise<void> {
  return invoke<void>("set_session_logging", { enabled });
}

export async function setSessionLogTimestamps(enabled: boolean): Promise<void> {
  return invoke<void>("set_session_log_timestamps", { enabled });
}

export async function setAutoReconnect(enabled: boolean): Promise<void> {
  return invoke<void>("set_auto_reconnect", { enabled });
}

/** Register or unregister the per-user ssh:// handler and persist the choice. */
export async function setSshLinkHandler(enabled: boolean): Promise<void> {
  return invoke<void>("set_ssh_link_handler", { enabled });
}

/** Persist whether incoming ssh:// links ask before connecting. */
export async function setConfirmSshLink(enabled: boolean): Promise<void> {
  return invoke<void>("set_confirm_ssh_link", { enabled });
}

/** Drain raw ssh:// URLs queued by cold start, forwarding or macOS events. */
export async function takePendingSshLinks(): Promise<string[]> {
  return invoke<string[]>("take_pending_ssh_links");
}

export async function setSessionLogDir(dir: string | null): Promise<void> {
  return invoke<void>("set_session_log_dir", { dir });
}

// ─── Backup / Restore Commands ──────────────────────────────────────

export async function exportData(destPath: string): Promise<void> {
  return invoke<void>("export_data", { destPath });
}

/** Overwrite mode: replaces all data with the zip contents. */
export async function importData(srcPath: string): Promise<void> {
  return invoke<void>("import_data", { srcPath });
}

export interface MergeConflict {
  file: string;
  key: string;
  current_label: string;
  backup_label: string;
}

export interface MergeScan {
  temp_dir: string;
  new_count: number;
  conflicts: MergeConflict[];
}

/** Merge step 1: scan backup for conflicts without writing anything. */
export async function scanMerge(srcPath: string): Promise<MergeScan> {
  return invoke<MergeScan>("scan_merge", { srcPath });
}

/** Merge step 2: apply the merge with user-provided conflict resolutions. */
export async function applyMerge(
  tempDir: string,
  resolutions: Record<string, "keep_current" | "use_backup">,
): Promise<string> {
  return invoke<string>("apply_merge", { tempDir, resolutions });
}

/** Restart the app process. */
export async function restartApp(): Promise<void> {
  return invoke<void>("restart_app");
}

export async function setLogFilePath(path: string | null): Promise<void> {
  return invoke<void>("set_log_file_path", { path });
}

export async function getLogStatus(): Promise<string | null> {
  return invoke<string | null>("get_log_status");
}

/** Forward a frontend log record to the Rust logger (persisted to comnd.log). */
export function logFrontend(level: string, tag: string, msg: string, args: string): Promise<void> {
  return invoke<void>("log_frontend", { level, tag, msg, args });
}

export async function saveLlmSettings(
  apiFormat: string,
  baseUrl: string,
  model: string,
  apiKey: string | null,
  contextLength: number,
): Promise<void> {
  return invoke<void>("save_llm_settings", {
    apiFormat,
    baseUrl,
    model,
    apiKey,
    contextLength,
  });
}

// ─── KB Import Commands ─────────────────────────────────────────────

// ─── Two-stage import (Phase 5.6) ────────────────────────────────────

export interface CommandPreview {
  command: Command;
  /** "ok" if all token checks pass; "warn" if tokens were dropped (Phase 5.3). */
  status: string;
  /** Human-readable issues (empty when status is "ok"). */
  issues: string[];
  /** True when the name exists in the bundled KB ("Overrides built-in entry"). */
  in_bundled?: boolean;
  /** The bundled command with the same name, for the compare view. */
  bundled?: Command | null;
}

export interface ExtractPreview {
  previews: CommandPreview[];
  platform: string;
  category: string;
  source_url: string;
  errors: string[];
}

/** Stage 1: extract + validate without writing. */
export async function extractKbPreview(
  url: string,
  platform: string,
  category: string,
  platformName?: string,
): Promise<ExtractPreview> {
  return invoke<ExtractPreview>("extract_kb_preview", {
    url,
    platform,
    category,
    platformName: platformName ?? null,
  });
}

/** Stage 1 from pasted page text (user's browser did the fetching). */
export async function extractKbPreviewFromText(
  text: string,
  sourceUrl: string,
  platform: string,
  category: string,
  platformName?: string,
): Promise<ExtractPreview> {
  return invoke<ExtractPreview>("extract_kb_preview_from_text", {
    text,
    sourceUrl: sourceUrl || null,
    platform,
    category,
    platformName: platformName ?? null,
  });
}

/** Stage 2: write the user-approved previews to YAML + reload. */
export async function commitKbImport(
  previews: CommandPreview[],
  platform: string,
  category: string,
  platformName?: string,
): Promise<number> {
  return invoke<number>("commit_kb_import", { previews, platform, category, platformName: platformName ?? null });
}

export async function testLlmConnection(): Promise<string[]> {
  return invoke<string[]>("test_llm_connection");
}

export async function listKbPlatforms(): Promise<string[]> {
  return invoke<string[]>("list_kb_platforms");
}

export async function getAllKbCommands(platform: string): Promise<Command[]> {
  return invoke<Command[]>("get_all_kb_commands", { platform });
}

export async function saveKbCommand(
  platform: string,
  category: string,
  name: string,
  syntax: string,
  description: string,
  mode: string,
  aliases: string[],
  tags: string[],
  /** Phase 5.8: optional token fields. tokensJson is a JSON array of CommandToken. */
  tokensJson?: string,
  order?: CommandOrder,
  negatable?: boolean,
): Promise<KbValidationIssue[] | null> {
  // Resolves to null when saved, or the blocking error-severity issues when the
  // validator refused the save. Rejects (throws) on I/O errors or malformed
  // token JSON — those are hard failures, not a validation verdict.
  return invoke<KbValidationIssue[] | null>("save_kb_command", {
    platform, category, name, syntax, description, mode, aliases, tags,
    tokensJson: tokensJson ?? null,
    order: order ?? null,
    negatable: negatable ?? null,
  });
}

export async function deleteKbCommand(
  platform: string,
  category: string,
  commandName: string,
  overrides: boolean,
): Promise<void> {
  return invoke<void>("delete_kb_command", { platform, category, commandName, overrides });
}

export async function disableKbCommand(
  platform: string,
  commandName: string,
): Promise<void> {
  return invoke<void>("disable_kb_command", { platform, commandName });
}

export async function enableKbCommand(
  platform: string,
  commandName: string,
): Promise<void> {
  return invoke<void>("enable_kb_command", { platform, commandName });
}

export async function getDisabledCommands(platform: string): Promise<string[]> {
  return invoke<string[]>("get_disabled_commands", { platform });
}

// ─── Command Replay (docs/specs/09-command-replay.md) ──────────────────────

export interface ReplayVariable {
  name: string;
}

export interface ReplayCommand {
  id: string;
  command: string; // template with {{name}} markers
  variables: ReplayVariable[];
  platform: string;
  created_at: string;
}

export async function replayList(): Promise<ReplayCommand[]> {
  return invoke<ReplayCommand[]>("replay_list");
}

export async function replaySave(cmd: ReplayCommand): Promise<ReplayCommand> {
  return invoke<ReplayCommand>("replay_save", { cmd });
}

export async function replayDelete(id: string): Promise<void> {
  return invoke<void>("replay_delete", { id });
}

// ─── Side panel (docs/plans/066-plan-side-panel-undock.md) ───────────

/** Position and size of the undocked panel window, in physical pixels. */
export interface PanelWindowGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PanelConfig {
  /** The user's choice of home; never whether the panel is open. */
  undocked: boolean;
  docked_width: number;
  window: PanelWindowGeometry | null;
}

export async function panelGetState(): Promise<PanelConfig> {
  return invoke<PanelConfig>("panel_get_state");
}

export async function panelSetUndocked(undocked: boolean): Promise<void> {
  return invoke<void>("panel_set_undocked", { undocked });
}

export async function panelSetDockedWidth(width: number): Promise<number> {
  return invoke<number>("panel_set_docked_width", { width });
}

export async function panelOpen(): Promise<PanelWindowGeometry> {
  return invoke<PanelWindowGeometry>("panel_open");
}

export async function panelClose(): Promise<void> {
  return invoke<void>("panel_close");
}

/** Debug-only: every app window with its rectangle (smoke suite). */
export async function testPanelWindows(): Promise<
  { label: string; x: number; y: number; width: number; height: number; visible: boolean; focused: boolean }[]
> {
  return invoke("test_panel_windows");
}

/** Debug-only: place the panel window and persist the rectangle (smoke suite). */
export async function testPanelSetGeometry(geometry: PanelWindowGeometry): Promise<void> {
  return invoke<void>("test_panel_set_geometry", { ...geometry });
}

// ─── NetBox Host Source Commands (plan §8.2) ─────────────────────────

export interface NetBoxFilters {
  status: string | null;
  sites: string[];
  roles: string[];
  tags: string[];
}

export interface NetBoxConfig {
  enabled: boolean;
  show_empty_folders: boolean;
  base_url: string;
  filters: NetBoxFilters;
  /** "skip" or "fallback" */
  platform_policy: string;
  platform_fallback: string | null;
  platform_overrides: Record<string, string>;
  default_username: string | null;
  default_port: number;
  default_credential: CredentialSource | null;
  /** Accept self-signed/unverifiable TLS certs (home labs; off by default). */
  allow_invalid_certs: boolean;
  /** Collapse a multi-IP chassis to its master member's primary IP. */
  use_master_primary_ip: boolean;
  /** Cache devices with no primary IP. Turning it on needs a refresh. */
  show_devices_without_primary_ip: boolean;
}

export interface NetBoxConfigState {
  config: NetBoxConfig;
  has_token: boolean;
}

export interface NetBoxTestResult {
  version: string;
  device_count: number;
}

export interface SyncReport {
  fetched: number;
  no_primary_ip: number;
  skipped_platform: number;
  unmatched_platforms: string[];
}

/** Per-device credential/username overlay. Null = inherit source defaults. */
export interface DeviceOverlay {
  username: string | null;
  port: number | null;
  credential: CredentialSource | null;
  last_connected: string | null;
  notes: string | null;
  /** Per-device opt-in for legacy SSH algorithms (issue #255, ADR 026). */
  legacy_ssh: LegacySshAlgorithms;
}

export interface NetBoxDeviceEntry {
  netbox_id: number;
  name: string;
  /** Primary IP without its CIDR mask; null when the device has none. */
  address: string | null;
  platform: string;
  site: string | null;
  location: string | null;
  tags: string[];
  status: string;
  /** Virtual chassis id, when the device belongs to one. */
  chassis_id: number | null;
  /** Virtual chassis name, when the device belongs to one. */
  chassis_name: string | null;
  /** Devices in the virtual chassis, for the host tooltip. */
  chassis_member_count: number | null;
  /** True when NetBox names this device the chassis master. */
  chassis_master: boolean;
  /** Position inside the chassis (NetBox vc_position). */
  vc_position: number | null;
  enabled: boolean;
  overlay: DeviceOverlay;
}

export interface NetBoxStatus {
  enabled: boolean;
  has_token: boolean;
  has_default_pw: boolean;
  last_synced: string | null;
  device_count: number;
  /** Whether the last sync cached devices with no primary IP. */
  includes_without_primary_ip: boolean;
}

export async function netboxGetConfig(): Promise<NetBoxConfigState> {
  return invoke<NetBoxConfigState>("netbox_get_config");
}

/** `defaultPassword` is stored in the OS keyring, never in config. Blank = unchanged. */
export async function netboxSaveConfig(
  config: NetBoxConfig,
  defaultPassword: string | null,
): Promise<NetBoxConfig> {
  return invoke<NetBoxConfig>("netbox_save_config", { config, defaultPassword });
}

export async function netboxSaveToken(token: string | null): Promise<void> {
  return invoke<void>("netbox_save_token", { token });
}

/** Test a URL + token without saving. Blank token falls back to the stored one. */
export async function netboxTestConnection(
  baseUrl: string,
  token: string | null,
  allowInvalidCerts: boolean,
): Promise<NetBoxTestResult> {
  return invoke<NetBoxTestResult>("netbox_test_connection", { baseUrl, token, allowInvalidCerts });
}

export async function netboxSync(): Promise<SyncReport> {
  return invoke<SyncReport>("netbox_sync");
}

export async function netboxGetDevices(): Promise<NetBoxDeviceEntry[]> {
  return invoke<NetBoxDeviceEntry[]>("netbox_get_devices");
}

export interface NetBoxChoice {
  slug: string;
  name: string;
}

export async function netboxGetSites(): Promise<NetBoxChoice[]> {
  return invoke<NetBoxChoice[]>("netbox_get_sites");
}

export async function netboxGetRoles(): Promise<NetBoxChoice[]> {
  return invoke<NetBoxChoice[]>("netbox_get_roles");
}

export async function netboxGetTags(): Promise<NetBoxChoice[]> {
  return invoke<NetBoxChoice[]>("netbox_get_tags");
}

export async function netboxSetDeviceEnabled(
  netboxId: number,
  enabled: boolean,
): Promise<void> {
  return invoke<void>("netbox_set_device_enabled", { netboxId, enabled });
}

/** `password` is stored in the OS keyring under the device's host key. Blank = unchanged. */
export async function netboxSetDeviceOverlay(
  netboxId: number,
  overlay: DeviceOverlay,
  password: string | null,
): Promise<void> {
  return invoke<void>("netbox_set_device_overlay", { netboxId, overlay, password });
}

export async function netboxGetStatus(): Promise<NetBoxStatus> {
  return invoke<NetBoxStatus>("netbox_get_status");
}

/** One interface's address, as shown in the NetBox side-panel tab. */
export interface NetBoxDeviceAddress {
  address: string;
  vrf: string | null;
}

export interface NetBoxDeviceInterface {
  id: number;
  name: string;
  addresses: NetBoxDeviceAddress[];
}

/** One VLAN the device is a member of; `group_id` is the grouping key and
 *  `group` the label (group names are only unique within a scope). */
export interface NetBoxDeviceVlan {
  id: number;
  vid: number;
  name: string;
  group_id: number | null;
  group: string | null;
}

/** One subnet: a VLAN's prefix or a prefix containing an interface address. */
export interface NetBoxDeviceSubnet {
  id: number;
  prefix: string;
  vrf: string | null;
}

/** A cabled peer device, before the main window resolves a Comnd host for it. */
export interface NetBoxDevicePeer {
  netbox_id: number;
  name: string;
  display: string | null;
  primary_ip: string | null;
}

/**
 * Live NetBox summary for one device (issue #177). Fetched fresh when the side
 * panel's NetBox tab is selected; never read from the sync cache.
 */
export interface NetBoxDeviceSummary {
  netbox_id: number;
  name: string;
  status: string;
  status_label: string;
  /** Tag slugs, matching the tags the synced host list carries. */
  tags: string[];
  device_type: string | null;
  device_type_id: number | null;
  site: string | null;
  site_id: number | null;
  location: string | null;
  location_id: number | null;
  rack: string | null;
  rack_id: number | null;
  position: number | null;
  face: string | null;
  primary_ip: string | null;
  interfaces: NetBoxDeviceInterface[];
  vlans: NetBoxDeviceVlan[];
  subnets: NetBoxDeviceSubnet[];
  peers: NetBoxDevicePeer[];
}

/** `hostId` is the `netbox:<id>` host id; the backend rejects any other form. */
export async function netboxGetDeviceSummary(hostId: string): Promise<NetBoxDeviceSummary> {
  return invoke<NetBoxDeviceSummary>("netbox_get_device_summary", { hostId });
}

// ─── Test Helpers (debug builds only) ───────────────────────────────

export async function testStartMockServer(): Promise<number> {
  return invoke<number>("test_mock_server");
}

export async function testStopMockServer(): Promise<void> {
  return invoke<void>("test_stop_mock_server");
}
