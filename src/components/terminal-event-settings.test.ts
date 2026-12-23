import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness } from "../../tests/harness";
import { applyTerminalEvents, defaultTerminalEvents, getTerminalEvents } from "../lib/terminal-event-rules";
import { TerminalEventSettings } from "./terminal-event-settings";

afterEach(() => applyTerminalEvents(defaultTerminalEvents()));

function mount() {
  const h = createHarness();
  h.ipc.mock("list_kb_platforms", ["linux-bash", "cisco-iosxe", "cisco-nxos"]);
  h.ipc.mock("set_terminal_events", undefined);
  applyTerminalEvents(defaultTerminalEvents());
  const root = h.mount();
  const saved = vi.fn();
  const settings = new TerminalEventSettings(root, saved);
  const edit = () => root.querySelector<HTMLButtonElement>('[data-event-edit="routing"]')!.click();
  return { h, root, saved, settings, edit };
}

describe("event settings", () => {
  it("edits one event with multiple platforms, a real color picker and optional case sensitivity", async () => {
    const { root, saved, settings, edit } = mount();
    expect(root.querySelector('[data-event-edit="commands"]')).toBeNull();
    expect(root.querySelector('[data-event-default="commands"]')).not.toBeNull();
    edit();
    const dialog = document.querySelector<HTMLElement>(".event-rule-modal")!;
    expect(dialog.textContent).not.toContain("sample output");
    const color = dialog.querySelector<HTMLInputElement>("#event-color")!;
    expect(color.type).toBe("color");
    const sensitive = dialog.querySelector<HTMLInputElement>("#event-case-sensitive")!;
    expect(sensitive.checked).toBe(false);
    color.value = "#123456"; sensitive.checked = true;
    dialog.querySelector<HTMLInputElement>('[value="juniper-junos"]')!.checked = false;
    dialog.querySelector<HTMLFormElement>("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    const rule = getTerminalEvents().rules.find((item) => item.id === "routing")!;
    expect(rule).toMatchObject({ color: "#123456", case_sensitive: true, platforms: ["cisco-iosxe", "cisco-nxos"] });
    expect(root.querySelectorAll('[data-event-edit="routing"]')).toHaveLength(1);
    settings.dispose();
  });

  it("re-renders a mounted editor when another surface applies new rules", () => {
    const { root, settings } = mount();
    expect(root.textContent).not.toContain("Applied elsewhere");
    const next = structuredClone(getTerminalEvents());
    next.rules.push({
      id: "applied", name: "Applied elsewhere", color: "#123456", type: "contains",
      values: ["x"], platforms: ["*"], case_sensitive: false, visible: true,
    });
    applyTerminalEvents(next);
    expect(root.textContent).toContain("Applied elsewhere");
    settings.dispose();
  });

  it("applies a visibility change before the save resolves so a new session sees it", async () => {
    const h = createHarness();
    h.ipc.mock("list_kb_platforms", []);
    applyTerminalEvents(defaultTerminalEvents());
    let release!: () => void;
    h.ipc.mockImpl("set_terminal_events", () => new Promise<void>((resolve) => { release = resolve; }));
    const root = h.mount();
    const saved = vi.fn();
    const settings = new TerminalEventSettings(root, saved);
    root.querySelector<HTMLInputElement>('[data-event-default="warnings"]')!.click();
    await vi.waitFor(() => expect(h.ipc.calls("set_terminal_events")).toHaveLength(1));
    expect(getTerminalEvents().rules.find((rule) => rule.id === "warnings")!.visible).toBe(false);
    release();
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(getTerminalEvents().rules.find((rule) => rule.id === "warnings")!.visible).toBe(false);
    settings.dispose();
  });

  it("serialises saves across editors so a pending enable is not reverted", async () => {
    const h = createHarness();
    h.ipc.mock("list_kb_platforms", []);
    applyTerminalEvents(defaultTerminalEvents());
    let release: (() => void) | null = null;
    const payloads: { enabled: boolean; rules: { id: string; visible: boolean }[] }[] = [];
    h.ipc.mockImpl("set_terminal_events", async (args) => {
      const events = args.events as { enabled: boolean; rules: { id: string; visible: boolean }[] };
      payloads.push(events);
      if (payloads.length === 1) await new Promise<void>((resolve) => { release = resolve; });
      return undefined;
    });
    const firstRoot = h.mount();
    const first = new TerminalEventSettings(firstRoot, () => {});
    firstRoot.querySelector<HTMLInputElement>("#events-enabled")!.click();
    const secondRoot = document.createElement("div");
    document.body.appendChild(secondRoot);
    const second = new TerminalEventSettings(secondRoot, () => {});
    secondRoot.querySelector<HTMLInputElement>('[data-event-default="warnings"]')!.click();
    await vi.waitFor(() => expect(payloads).toHaveLength(1));
    release!();
    await vi.waitFor(() => expect(payloads).toHaveLength(2));
    expect(payloads[1].enabled).toBe(true);
    expect(payloads[1].rules.find((rule) => rule.id === "warnings")!.visible).toBe(false);
    first.dispose();
    second.dispose();
    secondRoot.remove();
  });

  it("deletes an event only after confirmation, and never offers User commands", async () => {
    const { root, saved, settings } = mount();
    expect(root.querySelector('[data-event-delete="commands"]')).toBeNull();
    expect(root.querySelector('[data-event-edit="commands"]')).toBeNull();

    root.querySelector<HTMLButtonElement>('[data-event-delete="warnings"]')!.click();
    const dialog = document.querySelector<HTMLElement>(".delete-confirm")!;
    expect(dialog.textContent).toContain("Warnings");
    dialog.querySelector<HTMLButtonElement>(".confirm-cancel")!.click();
    expect(getTerminalEvents().rules.some((rule) => rule.id === "warnings")).toBe(true);
    expect(saved).not.toHaveBeenCalled();

    root.querySelector<HTMLButtonElement>('[data-event-delete="warnings"]')!.click();
    document.querySelector<HTMLButtonElement>(".delete-confirm .confirm-ok")!.click();
    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(getTerminalEvents().rules.some((rule) => rule.id === "warnings")).toBe(false);
    expect(root.querySelector('[data-event-delete="warnings"]')).toBeNull();
    settings.dispose();
  });

  it("cancels drafts, rejects missing platforms, and keeps previous rules after failed saves", async () => {
    const { h, root, saved, settings, edit } = mount();
    edit();
    document.querySelector<HTMLInputElement>("#event-name")!.value = "Discarded";
    document.querySelector<HTMLButtonElement>("#event-cancel")!.click();
    expect(root.textContent).toContain("Routing changes");
    edit();
    document.querySelectorAll<HTMLInputElement>('[name="event-platform"]').forEach((input) => { input.checked = false; });
    const form = document.querySelector<HTMLFormElement>("#event-rule-form")!;
    const submit = () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    submit();
    expect(document.querySelector("#event-rule-error")!.textContent).toContain("Choose at least");
    document.querySelector<HTMLInputElement>("#event-all-platforms")!.click();
    h.ipc.mockImpl("set_terminal_events", () => { throw new Error("disk full"); });
    submit();
    await vi.waitFor(() => expect(document.querySelector("#event-rule-error")!.textContent).toContain("Could not save"));
    expect(saved).not.toHaveBeenCalled();
    expect(getTerminalEvents().rules.find((item) => item.id === "routing")!.platforms).toHaveLength(3);
    settings.dispose();
  });
});
