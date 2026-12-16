/**
 * ssh:// link confirmation dialog (issue #358).
 *
 * Shows the validated target, lets the user adjust the username, and waits
 * for an explicit Connect. Cancel, Escape and backdrop click resolve cancel so
 * no connection attempt happens. The transient host is never saved.
 */

import { escAttr, escHtml } from "./format";
import { openModal } from "./modal";
import { formatSshLinkEndpoint, validateSshLinkUsername, type SshLink } from "./ssh-link";

export interface SshLinkDialogOptions {
  link: SshLink;
  /** Prefilled username: URL username, saved host username, or empty. */
  initialUsername: string;
  /** Saved connection's display name when hostname + port matched one. */
  savedHostName?: string | null;
}

export type SshLinkDialogResult =
  | { action: "connect"; username: string; dontAskAgain: boolean }
  | { action: "cancel" };

/**
 * Resolves with `{ action: "connect", username, dontAskAgain }` only after the
 * user presses Connect with a valid username. Every dismissal resolves cancel.
 */
export function openSshLinkDialog(opts: SshLinkDialogOptions): Promise<SshLinkDialogResult> {
  const endpoint = formatSshLinkEndpoint(opts.link);
  const savedNote = opts.savedHostName
    ? `<p class="form-hint">This matches your saved connection "${escHtml(opts.savedHostName)}". Its settings will be reused, and the host will not be changed.</p>`
    : `<p class="form-hint">No saved connection matches this address. Connecting will not save a new host.</p>`;

  return new Promise((resolve) => {
    const handle = openModal({
      panelClass: "modal-panel-sm ssh-link-dialog",
      content: `
        <h3 id="ssh-link-dialog-title">Connect to ${escHtml(endpoint)}?</h3>
        <p class="modal-intro">An ssh:// link wants to open a connection to <strong>${escHtml(endpoint)}</strong>.</p>
        ${savedNote}
        <form class="ssh-link-form" novalidate>
          <label class="ssh-link-field">
            <span>Username</span>
            <input
              type="text"
              class="form-input ssh-link-username"
              name="username"
              autocomplete="off"
              spellcheck="false"
              value="${escAttr(opts.initialUsername)}"
              aria-describedby="ssh-link-dialog-error"
            />
          </label>
          <label class="ssh-link-remember-row">
            <input type="checkbox" class="ssh-link-remember" />
            <span>Don't ask me again</span>
          </label>
          <div class="form-errors ssh-link-error" id="ssh-link-dialog-error" role="alert" aria-live="polite"></div>
          <div class="form-actions">
            <button type="button" class="btn-text ssh-link-cancel">Cancel</button>
            <button type="submit" class="btn-primary ssh-link-connect">Connect</button>
          </div>
        </form>
      `,
      initialFocus: ".ssh-link-username",
      onDismiss: () => resolve({ action: "cancel" }),
    });

    handle.panel.setAttribute("aria-labelledby", "ssh-link-dialog-title");

    const form = handle.panel.querySelector<HTMLFormElement>(".ssh-link-form")!;
    const input = handle.panel.querySelector<HTMLInputElement>(".ssh-link-username")!;
    const rememberBox = handle.panel.querySelector<HTMLInputElement>(".ssh-link-remember")!;
    const errorBox = handle.panel.querySelector<HTMLDivElement>(".ssh-link-error")!;

    const finishCancel = () => {
      handle.close();
      resolve({ action: "cancel" });
    };

    handle.panel
      .querySelector<HTMLButtonElement>(".ssh-link-cancel")!
      .addEventListener("click", finishCancel);

    input.addEventListener("input", () => {
      errorBox.textContent = "";
    });

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const checked = validateSshLinkUsername(input.value);
      if (!checked.ok) {
        errorBox.textContent = checked.error;
        input.focus();
        return;
      }
      const dontAskAgain = rememberBox.checked;
      handle.close();
      resolve({ action: "connect", username: checked.username, dontAskAgain });
    });
  });
}
