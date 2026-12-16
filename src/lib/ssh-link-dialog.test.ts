import { afterEach, describe, expect, it } from "vitest";
import { openSshLinkDialog } from "./ssh-link-dialog";
import { parseSshLink } from "./ssh-link";

function link(input: string) {
  const result = parseSshLink(input);
  if (!result.ok) throw new Error(result.error);
  return result.link;
}

function panel(): HTMLElement {
  return document.querySelector<HTMLElement>(".ssh-link-dialog")!;
}

function submit(): void {
  panel().querySelector<HTMLFormElement>(".ssh-link-form")!.dispatchEvent(
    new Event("submit", { cancelable: true, bubbles: true }),
  );
}

afterEach(() => {
  document.querySelectorAll("body > .modal-backdrop").forEach((el) => el.remove());
});

describe("openSshLinkDialog", () => {
  it("prefills the username and names the target with an accessible label", () => {
    void openSshLinkDialog({
      link: link("ssh://admin@core-sw1.example.com:2222"),
      initialUsername: "admin",
      savedHostName: "Core Switch",
    });
    const dialog = panel();
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("ssh-link-dialog-title");
    expect(dialog.textContent).toContain("core-sw1.example.com:2222");
    expect(dialog.textContent).toContain("Core Switch");
    const input = dialog.querySelector<HTMLInputElement>(".ssh-link-username")!;
    expect(input.value).toBe("admin");
    expect(input.classList.contains("form-input")).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it("explains that an unmatched link will not save a host", () => {
    void openSshLinkDialog({
      link: link("ssh://core-sw1.example.com"),
      initialUsername: "",
      savedHostName: null,
    });
    expect(panel().textContent).toContain("No saved connection matches");
    expect(panel().textContent).toContain("will not save a new host");
  });

  it("resolves cancel on Cancel, Escape and backdrop click", async () => {
    for (const dismiss of [
      () => panel().querySelector<HTMLButtonElement>(".ssh-link-cancel")!.click(),
      () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })),
      () => (document.querySelector<HTMLElement>(".modal-backdrop")!).click(),
    ]) {
      const result = openSshLinkDialog({
        link: link("ssh://core-sw1.example.com"),
        initialUsername: "admin",
      });
      dismiss();
      await expect(result).resolves.toEqual({ action: "cancel" });
    }
  });

  it("shows an inline error and stays open when the username is empty or unsafe", async () => {
    const result = openSshLinkDialog({
      link: link("ssh://core-sw1.example.com"),
      initialUsername: "",
    });
    submit();
    expect(panel().querySelector(".ssh-link-error")!.textContent).toContain("Enter a username");
    expect(document.querySelector(".ssh-link-dialog")).not.toBeNull();

    panel().querySelector<HTMLInputElement>(".ssh-link-username")!.value = "bad user";
    submit();
    expect(panel().querySelector(".ssh-link-error")!.textContent).toContain("letters, digits");
    expect(document.querySelector(".ssh-link-dialog")).not.toBeNull();

    panel().querySelector<HTMLInputElement>(".ssh-link-username")!.value = " admin ";
    submit();
    await expect(result).resolves.toEqual({
      action: "connect",
      username: "admin",
      dontAskAgain: false,
    });
  });

  it("reports Don't ask me again only when Connect is pressed", async () => {
    const result = openSshLinkDialog({
      link: link("ssh://core-sw1.example.com"),
      initialUsername: "admin",
    });
    panel().querySelector<HTMLInputElement>(".ssh-link-remember")!.checked = true;
    panel().querySelector<HTMLButtonElement>(".ssh-link-cancel")!.click();
    await expect(result).resolves.toEqual({ action: "cancel" });

    const next = openSshLinkDialog({
      link: link("ssh://core-sw1.example.com"),
      initialUsername: "admin",
    });
    panel().querySelector<HTMLInputElement>(".ssh-link-remember")!.checked = true;
    submit();
    await expect(next).resolves.toEqual({
      action: "connect",
      username: "admin",
      dontAskAgain: true,
    });
  });
});
