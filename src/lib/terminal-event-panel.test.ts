import { describe, expect, it, vi } from "vitest";
import { createHarness } from "../../tests/harness";
import { renderEventPanel } from "./terminal-event-panel";
import type { EventsSnapshot } from "./terminal-events";

describe("event panel", () => {
  it("keeps newer typing and clearing intact when earlier search snapshots arrive", () => {
    const root = createHarness().mount();
    const filter = vi.fn();
    const handlers = { eventFilter: filter };
    const state: EventsSnapshot = {
      kind: "events", owner: "session-a", enabled: true, query: "", querySeq: 0,
      filters: [], items: [], total: 0, selected: null,
    };
    renderEventPanel(root, state, handlers);
    const search = root.querySelector<HTMLInputElement>("#event-search")!;
    expect(root.querySelector(".event-filters")!.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(search.nextElementSibling).toBe(root.querySelector(".event-summary"));
    expect(root.querySelector(".event-summary")!.nextElementSibling).toBe(root.querySelector(".event-list"));
    expect(root.querySelectorAll('[data-event-nav="previous"], [data-event-nav="next"], [data-event-nav="latest"]')).toHaveLength(0);
    search.focus();
    const type = (value: string) => {
      search.value = value;
      search.dispatchEvent(new Event("input"));
    };
    type("d");
    type("disk");
    search.setSelectionRange(2, 2);
    // A reply for the earlier "d" must not replace the newer draft.
    renderEventPanel(root, { ...state, query: "d", querySeq: 1 }, handlers);
    expect(root.querySelector("#event-search")).toBe(search);
    expect(document.activeElement).toBe(search);
    expect(search.value).toBe("disk");
    expect(search.selectionStart).toBe(2);
    expect(filter).toHaveBeenLastCalledWith("session-a", "disk", undefined, undefined, 2);

    type("");
    renderEventPanel(root, { ...state, query: "disk", querySeq: 2 }, handlers);
    expect(search.value).toBe("");
    renderEventPanel(root, { ...state, query: "", querySeq: 3 }, handlers);
    expect(search.value).toBe("");
    renderEventPanel(root, { ...state, query: "restored", querySeq: 9 }, handlers);
    expect(search.value).toBe("restored");
  });

  it("ignores a delayed reply for an earlier query after the field loses focus", () => {
    const root = createHarness().mount();
    const filter = vi.fn();
    const state: EventsSnapshot = {
      kind: "events", owner: "session-a", enabled: true, query: "", querySeq: 0,
      filters: [{ id: "errors", name: "Errors", color: "#ff0000", checked: true, count: 0 }],
      items: [], total: 0, selected: null,
    };
    renderEventPanel(root, state, { eventFilter: filter });
    const search = root.querySelector<HTMLInputElement>("#event-search")!;
    search.focus();
    search.value = "disk";
    search.dispatchEvent(new Event("input"));
    search.blur();

    // The reply for a query typed before "disk" arrives late.
    renderEventPanel(root, { ...state, query: "d", querySeq: 0 }, { eventFilter: filter });
    expect(search.value).toBe("disk");
    renderEventPanel(root, { ...state, query: "disk", querySeq: 1 }, { eventFilter: filter });
    expect(search.value).toBe("disk");

    // A filter change carries the draft, so the engine cannot fall back to "d".
    root.querySelector<HTMLInputElement>(".event-filter input")!.click();
    expect(filter).toHaveBeenLastCalledWith("session-a", "disk", "errors", false, 1);
  });

  it("adds a temporary event from the panel and removes it from its filter chip", () => {
    const root = createHarness().mount();
    const handlers = { eventAddTemporary: vi.fn(), eventRemoveTemporary: vi.fn() };
    const state: EventsSnapshot = {
      kind: "events", owner: "session-a", enabled: true, query: "", querySeq: 0,
      filters: [{ id: "temporary-1", name: "10.0.0.1", color: "#f87171", checked: true, count: 2, temporary: true }],
      items: [], total: 0, selected: null,
    };
    renderEventPanel(root, state, handlers);
    const form = root.querySelector<HTMLFormElement>("#event-temporary-form")!;
    const input = root.querySelector<HTMLInputElement>("#event-temporary-input")!;
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    expect(submit.disabled).toBe(true);
    type("  bgp neighbor  ");
    expect(submit.disabled).toBe(false);
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(handlers.eventAddTemporary).toHaveBeenCalledWith("session-a", "  bgp neighbor  ");
    expect(input.value).toBe("");
    expect(submit.disabled).toBe(true);
    expect(document.activeElement).toBe(input);

    const remove = root.querySelector<HTMLButtonElement>('[data-event-remove="temporary-1"]')!;
    expect(remove.getAttribute("aria-label")).toBe("Remove temporary event 10.0.0.1");
    remove.click();
    expect(handlers.eventRemoveTemporary).toHaveBeenCalledWith("session-a", "temporary-1");
    expect(root.querySelector<HTMLInputElement>('[value="temporary-1"]')).not.toBeNull();
  });

  it("refuses empty, duplicate and over-limit temporary events with a visible reason", () => {
    const root = createHarness().mount();
    const handlers = { eventAddTemporary: vi.fn() };
    const make = (filters: EventsSnapshot["filters"]): EventsSnapshot => ({
      kind: "events", owner: "session-a", enabled: true, query: "", querySeq: 0,
      filters, items: [], total: 0, selected: null,
    });
    const temporary = (index: number): EventsSnapshot["filters"][number] => ({
      id: `temporary-${index}`, name: `sample ${index}`, color: "#f87171",
      checked: true, count: 0, temporary: true,
    });
    renderEventPanel(root, make([temporary(1), temporary(2)]), handlers);
    const input = root.querySelector<HTMLInputElement>("#event-temporary-input")!;
    const submit = root.querySelector<HTMLButtonElement>('.event-temporary-form button[type="submit"]')!;
    const status = root.querySelector<HTMLElement>("#event-temporary-status")!;
    const type = (value: string) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    type("SAMPLE 1");
    expect(submit.disabled).toBe(true);
    expect(status.textContent).toBe("That temporary event already exists.");
    submit.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(handlers.eventAddTemporary).not.toHaveBeenCalled();
    type("   ");
    expect(submit.disabled).toBe(true);
    expect(status.textContent).toBe("");

    const full = Array.from({ length: 16 }, (_, index) => temporary(index + 1));
    renderEventPanel(root, make(full), handlers);
    expect((root.querySelector<HTMLInputElement>("#event-temporary-input")!).disabled).toBe(true);
    expect(root.querySelector<HTMLInputElement>("#event-temporary-input")!.placeholder)
      .toBe("Temporary event limit reached");
    expect(root.querySelector<HTMLElement>("#event-temporary-status")!.textContent)
      .toContain("Temporary event limit reached");

    renderEventPanel(root, make([temporary(1)]), handlers);
    const relaxed = root.querySelector<HTMLInputElement>("#event-temporary-input")!;
    expect(relaxed.disabled).toBe(false);
    expect(relaxed.placeholder).toBe("Add temporary event...");
  });

  it("seeds a recreated panel from the engine so a stale reply cannot win", () => {
    const handlers = { eventFilter: vi.fn() };
    const state: EventsSnapshot = {
      kind: "events", owner: "session-a", enabled: true, query: "", querySeq: 5,
      filters: [], items: [], total: 0, selected: null,
    };
    const firstRoot = createHarness().mount();
    renderEventPanel(firstRoot, state, handlers);

    // The docked panel is replaced; the engine keeps its sequence.
    const secondRoot = document.createElement("div");
    document.body.appendChild(secondRoot);
    renderEventPanel(secondRoot, state, handlers);
    const search = secondRoot.querySelector<HTMLInputElement>("#event-search")!;
    search.value = "bgp";
    search.dispatchEvent(new Event("input"));
    expect(handlers.eventFilter).toHaveBeenLastCalledWith("session-a", "bgp", undefined, undefined, 6);

    // A reply for the pre-recreation edit must not replace the new draft.
    renderEventPanel(secondRoot, { ...state, query: "disk", querySeq: 5 }, handlers);
    expect(search.value).toBe("bgp");
    renderEventPanel(secondRoot, { ...state, query: "bgp", querySeq: 6 }, handlers);
    expect(search.value).toBe("bgp");
    secondRoot.remove();
  });

  it("keeps keyboard focus inside the filters after a temporary event is removed", () => {
    const root = createHarness().mount();
    const handlers = { eventRemoveTemporary: vi.fn() };
    const temporary = (index: number): EventsSnapshot["filters"][number] => ({
      id: `temporary-${index}`, name: `sample ${index}`, color: "#f87171",
      checked: true, count: 0, temporary: true,
    });
    const state = (filters: EventsSnapshot["filters"]): EventsSnapshot => ({
      kind: "events", owner: "session-a", enabled: true, query: "", querySeq: 0,
      filters, items: [], total: 0, selected: null,
    });
    renderEventPanel(root, state([temporary(1), temporary(2)]), handlers);
    const remove = root.querySelector<HTMLButtonElement>('[data-event-remove="temporary-1"]')!;
    remove.focus();
    remove.click();
    expect(handlers.eventRemoveTemporary).toHaveBeenCalledWith("session-a", "temporary-1");
    renderEventPanel(root, state([temporary(2)]), handlers);
    const focused = document.activeElement as HTMLElement;
    expect(root.querySelector(".event-filters")!.contains(focused)).toBe(true);
    expect(focused.dataset.eventRemove).toBe("temporary-2");
  });

  it("preserves the live search field while output updates and escapes device text", () => {
    const root = createHarness().mount();
    const filter = vi.fn(); const navigate = vi.fn();
    const handlers = { eventFilter: filter, eventNavigate: navigate };
    const state: EventsSnapshot = {
      kind: "events", owner: "session-a", enabled: true, query: "", querySeq: 0,
      filters: [{ id: "errors", name: "Errors", color: "#ff0000", checked: true, count: 1 }],
      items: [{ id: "1:errors", ruleId: "errors", name: "Errors", color: "#ff0000", text: "<img src=x onerror=alert(1)>", line: 42 }],
      total: 1, selected: null,
    };
    renderEventPanel(root, state, handlers);
    const search = root.querySelector<HTMLInputElement>("#event-search")!;
    search.focus(); search.value = "disk";
    search.dispatchEvent(new Event("input"));
    expect(filter).toHaveBeenCalledWith("session-a", "disk", undefined, undefined, 1);
    renderEventPanel(root, { ...state, query: "disk", querySeq: 1 }, handlers);
    expect(document.activeElement).toBe(search);
    expect(root.querySelector("img")).toBeNull();
    root.querySelector<HTMLButtonElement>('[data-event-nav="1:errors"]')!.click();
    expect(navigate).toHaveBeenCalledWith("session-a", "1:errors");
    root.querySelector<HTMLButtonElement>('[data-event-nav="1:errors"]')!.focus();
    renderEventPanel(root, { ...state, query: "disk", querySeq: 1, selected: "1:errors" }, handlers);
    expect((document.activeElement as HTMLElement).dataset.eventNav).toBe("1:errors");
    root.querySelector<HTMLInputElement>(".event-filter input")!.click();
    expect(filter).toHaveBeenLastCalledWith("session-a", "disk", "errors", false, 1);
  });
});
