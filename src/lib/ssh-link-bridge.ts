/**
 * ssh:// link dispatch — owns the Tauri event listener, the serial drain
 * queue and the opt-in / confirm-first admission checks (issue #358, ADR-034).
 *
 * Rust registers the OS handler, captures argv and queues raw URLs; this
 * bridge gates on the persisted opt-in, validates every URL and either opens
 * the confirmation dialog or connects through the supplied entry point.
 */

import { listen } from "@tauri-apps/api/event";
import {
  getAppConfig, setConfirmSshLink, takePendingSshLinks, type AppConfig, type Host,
} from "./tauri-api";
import {
  findMatchingHost, formatSshLinkEndpoint, parseSshLink, resolveSshLinkHost,
  validateSshLinkUsername,
} from "./ssh-link";
import {
  openSshLinkDialog, type SshLinkDialogOptions, type SshLinkDialogResult,
} from "./ssh-link-dialog";
import { showToast } from "./toast";
import { log, LogTag } from "./logger";

export interface SshLinkBridgeDeps {
  connect(
    host: Host,
    onConnected?: () => void,
    beforeDispatch?: () => Promise<boolean>,
  ): Promise<void>;
  loadHosts(): Promise<readonly Host[]>;
  getHostsFallback(): readonly Host[];
  reloadSettings(): Promise<void>;
  /** Test seams; production defaults use the Tauri IPC and dialog helpers. */
  subscribe?: (onLink: () => void) => Promise<unknown>;
  takePending?: () => Promise<string[]>;
  readConfig?: () => Promise<AppConfig>;
  confirmOff?: () => Promise<void>;
  prompt?: (options: SshLinkDialogOptions) => Promise<SshLinkDialogResult>;
  notify?: (message: string, type: "success" | "error" | "info", duration?: number) => void;
}

export interface SshLinkBridge {
  /** Attach the listener, then drain links already queued during startup. */
  start(): Promise<void>;
  /** Resolve once every enqueued drain has settled. */
  whenIdle(): Promise<void>;
}

export function createSshLinkBridge(deps: SshLinkBridgeDeps): SshLinkBridge {
  let queue: Promise<void> = Promise.resolve();
  let started: Promise<void> | null = null;

  const subscribe = deps.subscribe ?? ((onLink: () => void) => listen("comnd:ssh-link", onLink));
  const takePending = deps.takePending ?? takePendingSshLinks;
  const readConfig = deps.readConfig ?? getAppConfig;
  const confirmOff = deps.confirmOff ?? (() => setConfirmSshLink(false));
  const prompt = deps.prompt ?? openSshLinkDialog;
  const notify = deps.notify ?? showToast;

  const enqueue = (): void => {
    queue = queue
      .then(() => drain())
      .catch((err) => {
        log.warn(LogTag.Ssh, "ssh:// link handling failed:", err);
      });
  };

  async function readSshLinkConfig(): Promise<AppConfig | null> {
    try {
      return await readConfig();
    } catch (err) {
      log.warn(LogTag.Ssh, "Could not read ssh:// link settings:", err);
      notify("Could not check ssh:// link settings", "error", 6000);
      return null;
    }
  }

  /**
   * Final policy check before a link-originated connection reaches the tab
   * router. Link admission is not a one-shot snapshot: the handler may be
   * turned off, or confirmation turned back on, while host lookup or a
   * duplicate-session prompt is pending.
   */
  async function ensureDispatchAllowed(confirmed: boolean): Promise<boolean> {
    const config = await readSshLinkConfig();
    if (!config) return false;
    if (!config.ssh_link_handler) {
      log.info(LogTag.Ssh, "Ignoring ssh:// link because the handler is off");
      notify("ssh:// link handling is off — the link was not opened", "info", 6000);
      return false;
    }
    if (config.confirm_ssh_link && !confirmed) {
      log.info(LogTag.Ssh, "Aborting ssh:// link because confirmation was turned on");
      notify("ssh:// link confirmation is on — open the link again to confirm", "info", 6000);
      return false;
    }
    return true;
  }

  async function persistConfirmOff(): Promise<void> {
    try {
      await confirmOff();
      await deps.reloadSettings();
    } catch (err) {
      log.warn(LogTag.Ssh, "Could not save ssh:// link confirmation setting:", err);
      notify("Could not save the ssh:// link confirmation setting", "error", 6000);
    }
  }

  async function handle(raw: string): Promise<void> {
    const parsed = parseSshLink(raw);
    if (!parsed.ok) {
      log.warn(LogTag.Ssh, `Rejected incoming ssh:// link: ${parsed.error}`);
      notify(`Could not open ssh:// link: ${parsed.error}`, "error", 8000);
      return;
    }
    const { link } = parsed;

    let hosts: readonly Host[] = [];
    try {
      hosts = await deps.loadHosts();
    } catch (err) {
      log.warn(LogTag.Ssh, "Could not load hosts for ssh:// link matching:", err);
      hosts = deps.getHostsFallback();
    }
    const savedHost = findMatchingHost(hosts, link);
    const initialUsername = (link.username ?? savedHost?.username ?? "").trim();

    // Settings may have changed while hosts were loading.
    const config = await readSshLinkConfig();
    if (!config) return;
    if (!config.ssh_link_handler) {
      log.info(LogTag.Ssh, "Ignoring incoming ssh:// link because the handler is off");
      return;
    }

    if (config.confirm_ssh_link) {
      const result = await prompt({
        link,
        initialUsername,
        savedHostName: savedHost?.display_name ?? null,
      });
      if (result.action !== "connect") return;

      // Settings may have changed while the dialog was open.
      if (!(await ensureDispatchAllowed(true))) return;

      const checked = validateSshLinkUsername(result.username);
      if (!checked.ok) {
        notify(`Could not open ssh:// link: ${checked.error}`, "error", 8000);
        return;
      }
      const resolved = resolveSshLinkHost(link, savedHost, checked.username);
      const onConnected = result.dontAskAgain
        ? () => { void persistConfirmOff(); }
        : undefined;
      await deps.connect(resolved.host, onConnected, () => ensureDispatchAllowed(true));
      return;
    }

    if (!initialUsername) {
      const endpoint = formatSshLinkEndpoint(link);
      notify(
        `Could not open ssh://${endpoint}: no username was given and no saved connection has one`,
        "error",
        8000,
      );
      return;
    }
    const checked = validateSshLinkUsername(initialUsername);
    if (!checked.ok) {
      notify(`Could not open ssh:// link: ${checked.error}`, "error", 8000);
      return;
    }
    const resolved = resolveSshLinkHost(link, savedHost, checked.username);
    await deps.connect(resolved.host, undefined, () => ensureDispatchAllowed(false));
  }

  async function drain(): Promise<void> {
    for (;;) {
      let urls: string[];
      try {
        urls = await takePending();
      } catch (err) {
        log.warn(LogTag.Ssh, "Could not read pending ssh:// links:", err);
        return;
      }
      if (urls.length === 0) return;

      for (const raw of urls) {
        const config = await readSshLinkConfig();
        if (!config) return;
        if (!config.ssh_link_handler) {
          log.info(LogTag.Ssh, "Ignoring incoming ssh:// link because the handler is off");
          return;
        }
        await handle(raw);
      }
    }
  }

  function start(): Promise<void> {
    if (started) return started;
    started = (async () => {
      try {
        await subscribe(enqueue);
      } catch (err) {
        log.warn(LogTag.Ssh, "Could not listen for ssh:// links:", err);
      }
      // Attach the listener before draining so a link queued during startup
      // cannot slip into the gap between the first drain and registration.
      enqueue();
    })();
    return started;
  }

  async function whenIdle(): Promise<void> {
    await start();
    await queue;
  }

  return { start, whenIdle };
}
