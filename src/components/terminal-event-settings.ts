import { confirmDialog } from "../lib/confirm-dialog";
import { escAttr, escHtml } from "../lib/format";
import { icons } from "../lib/icons";
import { openModal, type ModalHandle } from "../lib/modal";
import { getPlatformMeta, PLATFORM_META } from "../lib/platforms";
import { listKbPlatforms, setTerminalEvents } from "../lib/tauri-api";
import { showToast } from "../lib/toast";
import {
  applyTerminalEvents, getTerminalEvents, validateEventRule,
  type TerminalEventConfig, type TerminalEventRule,
} from "../lib/terminal-event-rules";

/** Saves are serialised across editor instances. Settings re-renders replace
 *  the editor while a save may still be in flight, so each payload is built
 *  when its turn comes, from the latest applied config, never from a snapshot
 *  that a pending save can still change. */
let saveQueue: Promise<unknown> = Promise.resolve();

export class TerminalEventSettings {
  private modal: ModalHandle | null = null;
  private saving = false;
  private disposed = false;
  private rendered = "";
  private platforms = Object.keys(PLATFORM_META);
  private readonly appliedChange = () => {
    if (this.disposed || this.saving) return;
    if (JSON.stringify(getTerminalEvents()) === this.rendered) return;
    this.render();
  };

  constructor(private readonly root: HTMLElement, private readonly saved: (config: TerminalEventConfig) => void) {
    // Another surface can apply a rule change while this editor is mounted;
    // a replacement editor built from the old config must still catch up.
    window.addEventListener("comnd:terminal-events", this.appliedChange);
    this.render();
    void listKbPlatforms().then((ids) => {
      this.platforms = [...new Set([...this.platforms, ...ids])];
    }).catch((error: unknown) => showToast(`Could not load event platforms: ${error}`, "error"));
  }

  private render(focusSelector?: string): void {
    if (this.disposed) return;
    const config = getTerminalEvents();
    this.rendered = JSON.stringify(config);
    this.root.innerHTML = `
      <div class="settings-group-label event-settings-group">Event explorer</div>
      <div class="settings-row">
        <div class="settings-row-text"><label class="settings-row-label" for="events-enabled">Enable event explorer</label>
          <span class="settings-row-desc">Find important output using the Events side-panel tab and terminal overview ruler.</span></div>
        <div class="settings-row-control"><input type="checkbox" class="settings-switch" id="events-enabled" ${config.enabled ? "checked" : ""}></div>
      </div>
      <div class="event-settings-heading"><p class="settings-row-desc">Create an event once and assign it to multiple platforms.</p>
        <button type="button" class="btn-secondary btn-small" id="event-add" ${config.rules.length >= 64 ? "disabled" : ""}>+ Add event</button></div>
      <div class="event-settings-head" aria-hidden="true"><span>Event / assigned platforms</span><span>Default</span><span></span></div>
      <div class="event-settings-list">
        ${config.rules.map((rule) => `
          <div class="event-settings-row">
            <div class="event-settings-summary">
              <span class="event-rule-name"><span class="event-color" style="background-color:${escAttr(rule.color)}" aria-hidden="true"></span>${escHtml(rule.name)}</span>
              <p class="event-rule-values">${rule.type === "command" ? "Submitted commands only; authentication input excluded" : `${rule.type === "prefix" ? "Starts with" : "Contains"}: ${escHtml(rule.values.join(" / "))}${rule.case_sensitive ? " (case-sensitive)" : ""}`}</p>
              <div class="event-platform-tags">${rule.platforms.map((id) => `<span class="event-platform-tag">${escHtml(id === "*" ? "All platforms" : getPlatformMeta(id).label)}</span>`).join("")}</div>
            </div>
            <input type="checkbox" class="settings-switch" data-event-default="${escAttr(rule.id)}" aria-label="Show ${escAttr(rule.name)} by default" ${rule.visible ? "checked" : ""}>
            <div class="event-row-actions">
              ${rule.type === "command" ? "" : `<button type="button" class="btn-icon" data-event-edit="${escAttr(rule.id)}" aria-label="Edit ${escAttr(rule.name)}" title="Edit event">${icons.pencil}</button>
              <button type="button" class="btn-icon" data-event-delete="${escAttr(rule.id)}" aria-label="Delete ${escAttr(rule.name)}" title="Delete event">${icons.trash}</button>`}
            </div>
          </div>`).join("")}
      </div>

      <p class="settings-row-desc">Default controls visibility in new sessions. Live filters never change these rules. Events expire with scrollback and are not saved to disk. Commands are recorded only while the explorer is enabled.</p>`;
    this.root.querySelector<HTMLInputElement>("#events-enabled")!.addEventListener("change", (event) => {
      void this.save((next) => { next.enabled = (event.target as HTMLInputElement).checked; })
        .then(() => this.render("#events-enabled"));
    });
    this.root.querySelector("#event-add")!.addEventListener("click", () => this.edit());
    this.root.querySelectorAll<HTMLButtonElement>("[data-event-edit]").forEach((button) => {
      button.addEventListener("click", () => this.edit(button.dataset.eventEdit));
    });
    this.root.querySelectorAll<HTMLButtonElement>("[data-event-delete]").forEach((button) => {
      button.addEventListener("click", () => this.remove(button.dataset.eventDelete));
    });
    this.root.querySelectorAll<HTMLInputElement>("[data-event-default]").forEach((input) => {
      input.addEventListener("change", () => {
        void this.save((next) => {
          next.rules.find((rule) => rule.id === input.dataset.eventDefault)!.visible = input.checked;
        }).then(() => this.render(`[data-event-default="${input.dataset.eventDefault}"]`));
      });
    });
    if (focusSelector) this.root.querySelector<HTMLElement>(focusSelector)?.focus();
  }

  private save(mutate: (config: TerminalEventConfig) => void): Promise<boolean> {
    if (this.saving) return Promise.resolve(false);
    this.saving = true;
    this.setControlsDisabled(true);
    const run = saveQueue.then(async () => {
      const previous = getTerminalEvents();
      const next = structuredClone(previous);
      mutate(next);
      applyTerminalEvents(next);
      try {
        await setTerminalEvents(next);
      } catch (error) {
        if (JSON.stringify(getTerminalEvents()) === JSON.stringify(next)) {
          applyTerminalEvents(previous);
        }
        throw error;
      }
      this.saved(next);
      return true;
    }).catch((error: unknown) => {
      showToast(`Could not save terminal events: ${error}`, "error");
      return false;
    }).finally(() => {
      this.saving = false;
      if (!this.disposed) this.setControlsDisabled(false);
    });
    saveQueue = run;
    return run;
  }

  private setControlsDisabled(disabled: boolean): void {
    this.root.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button")
      .forEach((control) => { control.disabled = disabled; });
  }

  private edit(id?: string): void {
    const existing = getTerminalEvents().rules.find((rule) => rule.id === id);
    if (existing?.type === "command") return;
    const rule: TerminalEventRule = existing ? structuredClone(existing) : {
      id: crypto.randomUUID(), name: "", color: "#a78bfa", type: "contains",
      values: [], platforms: [], case_sensitive: false, visible: true,
    };
    const choices = [...new Set([...this.platforms, ...rule.platforms.filter((platform) => platform !== "*")])];
    const modal = openModal({
      panelClass: "host-form event-rule-modal",
      initialFocus: "#event-name",
      content: `
        <h2 id="event-rule-title">${existing ? "Edit event" : "Add event"}</h2>
        <form id="event-rule-form">
          <div class="event-editor-fields">
            <label><span>Event name</span><input id="event-name" class="form-input" maxlength="40" value="${escAttr(rule.name)}" required autocomplete="off"></label>
            <label><span>Marker color</span><input type="color" id="event-color" class="form-input event-color-picker" value="${escAttr(rule.color)}"></label>
          </div>
          <label><span>Detect events from</span><select id="event-type" class="form-input">
            <option value="contains" ${rule.type === "contains" ? "selected" : ""}>Output containing any match value</option>
            <option value="prefix" ${rule.type === "prefix" ? "selected" : ""}>Output starting with any match value</option>
          </select></label>
          <label><span>Match values</span><textarea id="event-values" class="form-input event-match-values" rows="4" required>${escHtml(rule.values.join("\n"))}</textarea></label>
          <p class="settings-row-desc">One literal value per line. No regular expressions.</p>
          <label class="event-checkbox"><input type="checkbox" id="event-case-sensitive" ${rule.case_sensitive ? "checked" : ""}>Case-sensitive matching</label>
          <fieldset class="form-auth-group event-platform-fieldset"><legend>Assigned platforms</legend>
            <label class="event-checkbox"><input id="event-all-platforms" type="checkbox" ${rule.platforms.includes("*") ? "checked" : ""}>All platforms</label>
            <div class="event-platform-choices">${choices.map((platform) => `<label class="event-checkbox"><input type="checkbox" name="event-platform" value="${escAttr(platform)}" ${rule.platforms.includes(platform) ? "checked" : ""}>${escHtml(getPlatformMeta(platform).label)}</label>`).join("")}</div>
          </fieldset>
          <label class="event-checkbox"><input type="checkbox" id="event-visible" ${rule.visible ? "checked" : ""}>Show by default in new sessions</label>
          <p id="event-rule-error" class="event-error" role="alert"></p>
          <div class="modal-actions"><button type="button" class="btn-text" id="event-cancel">Cancel</button><button type="submit" class="btn-primary">Save event</button></div>
        </form>`,
      onDismiss: () => { this.modal = null; },
    });
    this.modal = modal;
    modal.panel.setAttribute("aria-labelledby", "event-rule-title");
    const $ = <T extends HTMLElement>(selector: string) => modal.panel.querySelector<T>(selector)!;
    const allPlatforms = $<HTMLInputElement>("#event-all-platforms");
    const syncPlatforms = () => {
      modal.panel.querySelectorAll<HTMLInputElement>('[name="event-platform"]').forEach((input) => { input.disabled = allPlatforms.checked; });
    };
    syncPlatforms();
    allPlatforms.addEventListener("change", syncPlatforms);
    $<HTMLButtonElement>("#event-cancel").addEventListener("click", () => { modal.close(); this.modal = null; });
    $<HTMLFormElement>("#event-rule-form").addEventListener("submit", (event) => {
      event.preventDefault();
      rule.name = $<HTMLInputElement>("#event-name").value.trim();
      rule.color = $<HTMLInputElement>("#event-color").value;
      rule.type = $<HTMLSelectElement>("#event-type").value === "prefix" ? "prefix" : "contains";
      rule.values = [...new Set($<HTMLTextAreaElement>("#event-values").value.split("\n").filter((value) => value.trim()))];
      rule.case_sensitive = $<HTMLInputElement>("#event-case-sensitive").checked;
      rule.visible = $<HTMLInputElement>("#event-visible").checked;
      rule.platforms = allPlatforms.checked ? ["*"] : Array.from(modal.panel.querySelectorAll<HTMLInputElement>('[name="event-platform"]:checked'), (input) => input.value);
      const error = validateEventRule(rule, getTerminalEvents().rules);
      $<HTMLElement>("#event-rule-error").textContent = error ?? "";
      if (error || this.saving) return;
      const submit = $<HTMLButtonElement>('button[type="submit"]');
      submit.disabled = true;
      void this.save((next) => {
        const index = next.rules.findIndex((item) => item.id === rule.id);
        if (index >= 0) next.rules[index] = rule;
        else next.rules.push(rule);
      }).then((success) => {
        submit.disabled = false;
        if (!success) {
          $<HTMLElement>("#event-rule-error").textContent = "Could not save. Your previous rules are unchanged. Try again.";
          return;
        }
        modal.close(); this.modal = null;
        this.render(`[data-event-edit="${rule.id}"]`);
      });
    });
  }

  /** Built-in User commands has no editor and no delete control. */
  private remove(id: string | undefined): void {
    const rule = getTerminalEvents().rules.find((item) => item.id === id);
    if (!rule || rule.type === "command") return;
    confirmDialog({
      title: "Delete event",
      message: `Delete <strong>${escHtml(rule.name)}</strong>? Matching marks disappear from open terminals. This cannot be undone.`,
      confirmLabel: "Delete",
      destructive: true,
      onConfirm: () => {
        void this.save((next) => {
          next.rules = next.rules.filter((item) => item.id !== rule.id);
        }).then(() => this.render("#event-add"));
      },
    });
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener("comnd:terminal-events", this.appliedChange);
    this.modal?.close();
    this.modal = null;
  }
}
