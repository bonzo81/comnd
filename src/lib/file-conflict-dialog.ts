import { escHtml } from "./format";
import { openModal } from "./modal";

export type FileConflictChoice = "replace" | "skip";

export function chooseFileConflict(name: string, folder = false, signal?: AbortSignal): Promise<{ choice: FileConflictChoice; remember: boolean } | null> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const dismiss = () => {
      signal?.removeEventListener("abort", abort);
      resolve(null);
    };
    const abort = () => {
      modal.close();
      dismiss();
    };
    const modal = openModal({
      panelClass: "delete-confirm",
      content: `
        <h3 id="file-conflict-title">${folder ? "Folder" : "File"} already exists</h3>
        <p>${escHtml(name)} already exists at the destination.${folder ? " Merge its contents?" : ""}</p>
        <label><input type="checkbox" class="file-conflict-remember"> Remember this choice for this connection</label>
        <div class="form-actions">
          <button type="button" class="btn-text file-conflict-cancel">Cancel</button>
          <button type="button" class="btn-secondary file-conflict-skip">Skip</button>
          <button type="button" class="btn-primary file-conflict-replace">${folder ? "Merge" : "Replace"}</button>
        </div>`,
      initialFocus: ".file-conflict-cancel",
      onDismiss: dismiss,
    });
    signal?.addEventListener("abort", abort, { once: true });
    modal.panel.setAttribute("aria-labelledby", "file-conflict-title");
    const finish = (choice: FileConflictChoice | null) => {
      const remember = modal.panel.querySelector<HTMLInputElement>(".file-conflict-remember")!.checked;
      signal?.removeEventListener("abort", abort);
      modal.close();
      resolve(choice ? { choice, remember } : null);
    };
    modal.panel.querySelector(".file-conflict-cancel")!.addEventListener("click", () => finish(null));
    modal.panel.querySelector(".file-conflict-skip")!.addEventListener("click", () => finish("skip"));
    modal.panel.querySelector(".file-conflict-replace")!.addEventListener("click", () => finish("replace"));
  });
}
