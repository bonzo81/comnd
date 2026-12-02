/**
 * Update confirmation — the title-bar indicator must ask before it applies an
 * update. The dialog and the re-entry guard live here so the click gate is
 * unit-testable; main.ts only wires the toasts and logging.
 *
 * Cancel/Esc/backdrop close the dialog without touching the updater state; the
 * pending update and the visible indicator stay exactly as they were.
 */

import { confirmDialog } from "./confirm-dialog";
import { escHtml } from "./format";
import {
  applyAvailableUpdate,
  currentUpdateAction,
  getUpdateStatus,
  type UpdateActionKind,
} from "./updater";

export interface UpdatePrompt {
  title: string;
  /** May contain escaped HTML; confirmDialog injects it. */
  message: string;
  confirmLabel: string;
  destructive: boolean;
}

export type UpdateApplyResult = "installed" | "opened-release-page";

export interface UpdateConfirmHandlers {
  /** Called after applyAvailableUpdate resolves. */
  onApplied?: (result: UpdateApplyResult) => void;
  /** Called when applyAvailableUpdate rejects. */
  onFailed?: (err: unknown) => void;
}

/** Confirmation copy for the version on offer and the action the click takes. */
export function describeUpdatePrompt(
  version: string | null,
  action: UpdateActionKind,
): UpdatePrompt {
  const offeredVersion = version ? escHtml(version) : null;

  if (action === "open-release-page") {
    return {
      title: offeredVersion
        ? `Open the Comnd ${offeredVersion} release page?`
        : "Open the latest release page?",
      message: offeredVersion
        ? `Comnd ${offeredVersion} is available. This install cannot update itself, so your browser will open the GitHub release page.`
        : "The latest version of Comnd is available. This install cannot update itself, so your browser will open the GitHub release page.",
      confirmLabel: "Open release page",
      destructive: false,
    };
  }

  return {
    title: offeredVersion ? `Install Comnd ${offeredVersion}?` : "Install the latest update?",
    message: offeredVersion
      ? `Comnd ${offeredVersion} will be downloaded and installed, then Comnd will restart. <strong>Live SSH sessions will end.</strong>`
      : "The latest update will be downloaded and installed, then Comnd will restart. <strong>Live SSH sessions will end.</strong>",
    confirmLabel: "Install and restart",
    destructive: true,
  };
}

let dialogOpen = false;

/** True while the update confirmation is on screen. */
export function isUpdateConfirmOpen(): boolean {
  return dialogOpen;
}

/**
 * Show the confirmation for the pending update. Returns false when a dialog is
 * already up or there is nothing available to confirm. Only Confirm calls
 * applyAvailableUpdate; Cancel, Esc and a backdrop click leave everything as
 * it was.
 */
export function confirmUpdate(handlers: UpdateConfirmHandlers = {}): boolean {
  if (dialogOpen) return false;

  const status = getUpdateStatus();
  if (status.state !== "update-available") return false;

  dialogOpen = true;
  confirmDialog({
    ...describeUpdatePrompt(status.version, currentUpdateAction()),
    cancelIsDefault: true,
    onConfirm: () => {
      dialogOpen = false;
      void applyAvailableUpdate()
        .then((result) => handlers.onApplied?.(result))
        .catch((err: unknown) => handlers.onFailed?.(err));
    },
    onCancel: () => {
      dialogOpen = false;
    },
  });
  return true;
}
