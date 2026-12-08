import { afterEach, describe, expect, it, vi } from "vitest";
import { confirmPasteText } from "./paste-confirm-dialog";

function open(text: string, onSend = vi.fn(), onCancel = vi.fn()) {
  confirmPasteText({ text, onSend, onCancel });
  return { onSend, onCancel };
}

function overlay() {
  return document.querySelector<HTMLDivElement>("body > .modal-backdrop");
}

function area() {
  return overlay()!.querySelector<HTMLTextAreaElement>(".paste-confirm-text")!;
}

afterEach(() => {
  document.querySelectorAll("body > .modal-backdrop").forEach((el) => el.remove());
});

describe("confirmPasteText", () => {
  it("opens with the clipboard text in the editable box", () => {
    const text = "show run\nshow version\n";
    open(text);
    expect(area().value).toBe(text);
    expect(document.activeElement).toBe(area());
  });

  it("names the dialog from its heading", () => {
    open("show run\nshow version\n");
    const panel = overlay()!.querySelector<HTMLDivElement>(".modal-panel")!;
    const id = panel.getAttribute("aria-labelledby");
    expect(id).toBeTruthy();
    expect(panel.querySelector(`#${id}`)?.textContent).toBe("Send pasted text?");
  });

  it("sends the edited text as it stands", () => {
    const edited = "show run\nno show version\n";
    const { onSend } = open("show run\nshow version\n");
    area().value = edited;
    overlay()!.querySelector<HTMLButtonElement>(".paste-confirm-send")!.click();
    expect(onSend).toHaveBeenCalledWith(edited);
    expect(overlay()).toBeNull();
  });

  it("cancel sends nothing and closes", () => {
    const { onSend, onCancel } = open("show run\nshow version\n");
    overlay()!.querySelector<HTMLButtonElement>(".paste-confirm-cancel")!.click();
    expect(onSend).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(overlay()).toBeNull();
  });
});
