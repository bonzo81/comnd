/**
 * Multi-line paste confirmation — the gate's confirm step (ADR-031).
 *
 * The clipboard text is set as the textarea's value, never interpolated into
 * markup, so arbitrary pasted content cannot become HTML. Send passes the box
 * contents as they stand; Cancel, Escape and a backdrop click send nothing.
 */

import { openModal } from "./modal";

let pasteDialogSeq = 0;

export interface PasteConfirmOptions {
  /** Clipboard text, already known to contain CR or LF. */
  text: string;
  /** Receives the textarea contents on Send. Not called on cancel. */
  onSend: (text: string) => void;
  /** Called when dismissed without sending. */
  onCancel?: () => void;
}

/** Returns a close function for callers that must force-teardown the dialog. */
export function confirmPasteText(opts: PasteConfirmOptions): () => void {
  const titleId = `paste-confirm-title-${++pasteDialogSeq}`;
  const handle = openModal({
    panelClass: "paste-confirm modal-panel-wide",
    content: `
      <h3 id="${titleId}">Send pasted text?</h3>
      <p class="modal-intro">This text contains line breaks. The device runs each line as it arrives. Check it, edit it if needed, then choose Send.</p>
      <textarea class="form-input paste-confirm-text" rows="10" spellcheck="false" aria-label="Pasted text"></textarea>
      <div class="form-actions">
        <button class="btn-text paste-confirm-cancel">Cancel</button>
        <button class="btn-primary paste-confirm-send">Send</button>
      </div>
    `,
    initialFocus: ".paste-confirm-text",
    onDismiss: () => opts.onCancel?.(),
  });
  handle.panel.setAttribute("aria-labelledby", titleId);

  const area = handle.panel.querySelector<HTMLTextAreaElement>(".paste-confirm-text")!;
  area.value = opts.text;

  handle.panel
    .querySelector<HTMLButtonElement>(".paste-confirm-cancel")!
    .addEventListener("click", () => {
      handle.close();
      opts.onCancel?.();
    });
  handle.panel
    .querySelector<HTMLButtonElement>(".paste-confirm-send")!
    .addEventListener("click", () => {
      const edited = area.value;
      handle.close();
      opts.onSend(edited);
    });

  return handle.close;
}
