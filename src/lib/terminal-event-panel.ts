import { escAttr, escHtml } from "./format";
import { icons } from "./icons";
import type { SidePanelHandlers } from "./side-panel-render";
import { TEMPORARY_LIMIT, type EventsSnapshot } from "./terminal-events";

let nextQueryId = 0;

/** Unique per edit, so a recreated panel cannot reuse an identity that an
 *  edit from before the recreation still has in flight. */
function newQueryId(): string {
  return `${Date.now().toString(36)}-${(++nextQueryId).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** The add form is only usable when the value is new and the session has room. */
function syncTemporaryForm(root: HTMLElement): void {
  const input = root.querySelector<HTMLInputElement>("#event-temporary-input");
  const button = root.querySelector<HTMLButtonElement>('.event-temporary-form button[type="submit"]');
  const status = root.querySelector<HTMLElement>("#event-temporary-status");
  if (!input || !button || !status) return;
  const atLimit = root.querySelectorAll(".event-filter-temporary").length >= TEMPORARY_LIMIT;
  const value = input.value.trim().toLowerCase();
  const duplicate = value.length > 0 && [...root.querySelectorAll(".event-filter-temporary .event-filter-name")]
    .some((name) => (name.textContent ?? "").trim().toLowerCase() === value);
  input.disabled = atLimit;
  input.placeholder = atLimit ? "Temporary event limit reached" : "Add temporary event...";
  button.disabled = atLimit || !value || duplicate;
  status.textContent = atLimit
    ? `Temporary event limit reached. Remove one to add another. The limit is ${TEMPORARY_LIMIT}.`
    : duplicate ? "That temporary event already exists." : "";
}

export function renderEventPanel(
  root: HTMLElement,
  snapshot: EventsSnapshot,
  handlers: Pick<SidePanelHandlers, "eventFilter" | "eventNavigate" | "eventAddTemporary" | "eventRemoveTemporary">,
): void {
  if (!snapshot.enabled) {
    root.innerHTML = '<p class="sb-placeholder">Enable Event explorer in Settings > Terminal to collect session events.</p>';
    return;
  }
  if (root.querySelector<HTMLElement>(".event-panel")?.dataset.owner !== snapshot.owner) {
    root.innerHTML = `
      <section class="event-panel" aria-label="Terminal events" data-owner="${escAttr(snapshot.owner)}">
        <h2 class="event-panel-title">Events</h2>
        <form class="event-temporary-form" id="event-temporary-form">
          <label class="visually-hidden" for="event-temporary-input">Add a temporary event</label>
          <input id="event-temporary-input" class="form-input form-input-sm" type="text" maxlength="256" placeholder="Add temporary event..." autocomplete="off" />
          <button type="submit" class="btn-secondary btn-small" disabled>Add</button>
          <p id="event-temporary-status" class="visually-hidden" role="status"></p>
        </form>
        <fieldset class="event-filters"><legend class="visually-hidden">Event types</legend></fieldset>
        <label class="visually-hidden" for="event-search">Filter event text</label>
        <input id="event-search" class="form-input form-input-sm" type="search" maxlength="256" placeholder="Filter event text..." />
        <p class="event-summary" role="status" aria-live="polite"></p>
        <div class="event-list" aria-label="Matching events"></div>
      </section>`;
    root.querySelector<HTMLFormElement>("#event-temporary-form")!.addEventListener("submit", (event) => {
      event.preventDefault();
      const input = root.querySelector<HTMLInputElement>("#event-temporary-input")!;
      const button = root.querySelector<HTMLButtonElement>('.event-temporary-form button[type="submit"]')!;
      if (button.disabled) return;
      handlers.eventAddTemporary?.(snapshot.owner, input.value);
      input.value = "";
      input.focus();
      syncTemporaryForm(root);
    });
    root.querySelector<HTMLInputElement>("#event-temporary-input")!.addEventListener("input", () => syncTemporaryForm(root));
    root.querySelector(".event-filters")!.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const remove = target.closest<HTMLButtonElement>("[data-event-remove]");
      if (remove) handlers.eventRemoveTemporary?.(snapshot.owner, remove.dataset.eventRemove!);
    });
    root.querySelector<HTMLInputElement>("#event-search")!.addEventListener("input", (event) => {
      const input = event.target as HTMLInputElement;
      const id = newQueryId();
      input.dataset.sentId = id;
      handlers.eventFilter?.(snapshot.owner, input.value, undefined, undefined, id);
    });
    root.querySelector(".event-filters")!.addEventListener("change", (event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement)) return;
      const search = root.querySelector<HTMLInputElement>("#event-search")!;
      handlers.eventFilter?.(
        snapshot.owner, search.value, input.value, input.checked, search.dataset.sentId ?? "",
      );
    });
    root.querySelector(".event-panel")!.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest<HTMLButtonElement>("[data-event-nav]");
      if (button) handlers.eventNavigate?.(snapshot.owner, button.dataset.eventNav!);
    });
  }
  const search = root.querySelector<HTMLInputElement>("#event-search")!;
  // Replies can arrive out of order (an undocked round trip), and a panel can
  // be rebuilt while an edit is still in flight. A reply may only write the
  // field when it carries the identity of the newest edit this panel sent;
  // a panel that has sent nothing adopts whatever the engine applied.
  const sentId = search.dataset.sentId;
  if ((!sentId || snapshot.queryId === sentId) && search.value !== snapshot.query) {
    search.value = snapshot.query;
  }
  const filters = root.querySelector<HTMLElement>(".event-filters")!;
  const key = JSON.stringify(snapshot.filters.map(({ id, name, color, temporary }) => [id, name, color, !!temporary]));
  if (filters.dataset.key !== key) {
    filters.dataset.key = key;
    // The rebuild replaces every filter control, including the one a keyboard
    // user just activated; remember it so focus stays in the filter area.
    const active = document.activeElement;
    const focusInFilters = active instanceof HTMLElement && filters.contains(active);
    const focusedRemove = focusInFilters ? active.dataset.eventRemove : undefined;
    const focusedValue = focusInFilters && active instanceof HTMLInputElement ? active.value : undefined;
    filters.innerHTML = '<legend class="visually-hidden">Event types</legend>' + snapshot.filters.map((filter) => {
      const item = `<input type="checkbox" value="${escAttr(filter.id)}">
        <span class="event-color" style="background-color:${escAttr(filter.color)}" aria-hidden="true"></span>
        <span class="event-filter-name">${escHtml(filter.name)}</span><span class="event-filter-count"></span>`;
      return filter.temporary
        ? `<span class="event-filter event-filter-temporary">
            <label class="event-filter-toggle">${item}</label>
            <button type="button" class="btn-icon event-filter-remove" data-event-remove="${escAttr(filter.id)}" aria-label="Remove temporary event ${escAttr(filter.name)}" title="Remove temporary event">${icons.x}</button>
          </span>`
        : `<label class="event-filter">${item}</label>`;
    }).join("");
    if (focusInFilters) {
      const removes = [...filters.querySelectorAll<HTMLElement>("[data-event-remove]")];
      const target = focusedRemove !== undefined
        ? removes.find((button) => button.dataset.eventRemove === focusedRemove) ?? removes[0]
        : [...filters.querySelectorAll<HTMLInputElement>("input")]
          .find((input) => input.value === focusedValue);
      const firstControl = filters.querySelector<HTMLElement>("input");
      (target ?? firstControl ?? root.querySelector<HTMLElement>("#event-temporary-input"))?.focus();
    }
  }
  snapshot.filters.forEach((filter, index) => {
    const row = filters.querySelectorAll(".event-filter")[index];
    row.querySelector<HTMLInputElement>("input")!.checked = filter.checked;
    row.querySelector(".event-filter-count")!.textContent = String(filter.count);
  });
  root.querySelector(".event-summary")!.textContent = `${snapshot.total} matching ${snapshot.total === 1 ? "event" : "events"}${snapshot.total > snapshot.items.length ? `; showing ${snapshot.items.length}` : ""}`;
  const list = root.querySelector<HTMLElement>(".event-list")!;
  const focused = document.activeElement instanceof HTMLElement && list.contains(document.activeElement)
    ? document.activeElement.dataset.eventNav : undefined;
  const scroll = list.scrollTop;
  const previousSelection = list.dataset.selected;
  list.innerHTML = snapshot.items.length ? snapshot.items.map((item) => `
    <button type="button" class="event-item btn-text${snapshot.selected === item.id ? " selected" : ""}" data-event-nav="${escAttr(item.id)}" ${snapshot.selected === item.id ? 'aria-current="true"' : ""}>
      <span class="event-item-heading"><span class="event-color" style="background-color:${escAttr(item.color)}" aria-hidden="true"></span><span class="event-item-name">${escHtml(item.name)}</span><span class="event-line-number">Line ${item.line + 1}</span></span>
      <span class="event-item-text">${escHtml(item.text)}</span>
    </button>`).join("") : '<p class="sb-placeholder">No matching events in retained session history.</p>';
  list.scrollTop = scroll;
  if (focused) {
    Array.from(list.querySelectorAll<HTMLButtonElement>("[data-event-nav]"))
      .find((button) => button.dataset.eventNav === focused)?.focus({ preventScroll: true });
  }
  list.dataset.selected = snapshot.selected ?? "";
  if (snapshot.selected && previousSelection !== snapshot.selected) {
    list.querySelector(".selected")?.scrollIntoView?.({ block: "nearest" });
  }
  syncTemporaryForm(root);
}
