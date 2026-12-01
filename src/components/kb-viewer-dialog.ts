/**
 * KB Viewer Dialog — browse all commands in the knowledge base
 * Shows commands grouped by category for a selected platform.
 */

import { Command, listKbPlatforms, getAllKbCommands, saveKbCommand, deleteKbCommand, disableKbCommand, enableKbCommand, PlatformIndex, loadPlatformIndex, KbValidationIssue } from "../lib/tauri-api";
import { SidebarContent, wireExampleCopy, wireReferenceLink } from "../lib/sidebar-content";
import { refreshValidation } from "../lib/validation-cache";
import { escAttr, escHtml, formatMode } from "../lib/format";
import { confirmDialog } from "../lib/confirm-dialog";
import { moveListItem } from "../lib/listbox-nav";
import { icons } from "../lib/icons";
import { getSearchIncludeTags } from "../lib/search-prefs";

interface KbCategory {
  name: string;
  commands: Command[];
}

export class KbViewerDialog {
  private container: HTMLElement | null = null;
  private platforms: string[] = [];
  private selectedPlatform: string = "";
  private commands: Command[] = [];
  private categories: KbCategory[] = [];
  private filteredCommands: Command[] = [];
  private selectedIndex = 0;
  private searchQuery = "";
  private selectedCommand: Command | null = null;
  private platformIndex: PlatformIndex | null = null;
  private editing = false;
  private editCategory = "";
  private editName = "";
  private editSyntax = "";
  private editDescription = "";
  private editMode = "";
  private editAliases = "";
  private editTags = "";
  // Phase 5.8: minimal token editor — raw JSON in a textarea. The KB viewer
  // renders the parsed result so the user sees what they wrote.
  private editTokensJson = "";
  private editOrder = "";
  private editNegatable = false;
  private saving = false;

  async mount(container: HTMLElement, platform?: string) {
    this.container = container;
    this.renderLoading();

    try {
      this.platforms = await listKbPlatforms();
      if (this.platforms.length === 0) {
        // An empty registry means the bundled KB was not found at startup.
        // Without this branch, both load paths below are skipped and the
        // spinner from renderLoading() spins forever.
        this.renderError(
          "No knowledge base platforms found. The bundled knowledge base may be missing from this installation."
        );
        return;
      }
      if (platform && this.platforms.includes(platform)) {
        this.selectedPlatform = platform;
      } else {
        this.selectedPlatform = this.platforms[0];
      }
      await this.loadPlatform();
    } catch (err) {
      this.renderError(`Failed to load platforms: ${err}`);
    }
  }

  private async loadPlatform() {
    if (!this.container) return;
    this.renderLoading();

    try {
      this.platformIndex = await loadPlatformIndex(this.selectedPlatform);
      this.commands = await getAllKbCommands(this.selectedPlatform);
      void refreshValidation(this.selectedPlatform);
      this.categorizeCommands();
      this.searchQuery = "";
      this.applyFilter();
      this.render({ resetScroll: true });
    } catch (err) {
      this.renderError(`Failed to load commands: ${err}`);
    }
  }

  private categorizeCommands() {
    const categoryMap = new Map<string, Command[]>();
    for (const cmd of this.commands) {
      const cat = cmd.category || "uncategorized";
      if (!categoryMap.has(cat)) {
        categoryMap.set(cat, []);
      }
      categoryMap.get(cat)!.push(cmd);
    }
    this.categories = [];
    categoryMap.forEach((cmds, name) => {
      this.categories.push({ name, commands: cmds });
    });
    this.categories.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** One membership rule: the same predicate decides what renders and filters. */
  private matchesQuery(cmd: Command): boolean {
    const q = this.searchQuery.toLowerCase().trim();
    if (!q) return true;
    if (cmd.name.toLowerCase().includes(q)) return true;
    if (cmd.aliases.some((a) => a.toLowerCase().includes(q))) return true;
    return getSearchIncludeTags() && cmd.tags.some((t) => t.toLowerCase().includes(q));
  }

  private applyFilter(selectedName?: string) {
    // The one order for the whole list: categories in render order, commands
    // in store order inside each. Rendering and the arrow keys both walk this
    // list, so one step always moves one visible row.
    this.filteredCommands = this.categories.flatMap((category) =>
      category.commands.filter((cmd) => this.matchesQuery(cmd)),
    );
    if (selectedName) {
      const idx = this.filteredCommands.findIndex((cmd) => cmd.name === selectedName);
      this.selectedIndex = idx >= 0 ? idx : 0;
      this.selectedCommand = idx >= 0 ? this.filteredCommands[idx] : null;
    } else {
      this.selectedIndex = 0;
      this.selectedCommand = null;
    }
  }

  private renderLoading() {
    if (!this.container) return;
    const inner = `
      <div class="import-progress">
        <div class="import-spinner"></div>
        <div class="import-stage">Loading knowledge base…</div>
      </div>
    `;
    this.container.innerHTML = inner;
  }

  private renderError(message: string) {
    if (!this.container) return;
    const inner = `
      <div class="import-error">
        <div class="import-error-icon">!</div>
        <h3>Error</h3>
        <p class="import-error-message">${escHtml(message)}</p>
        <button class="btn-secondary" id="kb-viewer-close-error">Close</button>
      </div>
    `;
    this.container.innerHTML = inner;
    this.container.querySelector("#kb-viewer-close-error")?.addEventListener("click", () => this.close());
  }

  private render({ resetScroll = false } = {}) {
    if (!this.container) return;

    // Replacing the container destroys the scroll container, so the list would
    // return to the top on every selection. Everything below the header is the
    // same list unless the platform or the query changed; preserve the offset
    // and the row focus across the re-render instead.
    const list = this.container.querySelector<HTMLElement>(".kb-command-list");
    const scrollTop = resetScroll ? 0 : list?.scrollTop ?? 0;
    const active = document.activeElement;
    const hadRowFocus = active instanceof HTMLElement
      && active.classList.contains("kb-command-item")
      && this.container.contains(active);

    this.container.innerHTML = `
      <div class="kb-viewer-toolbar">
        <input type="text" id="kb-search" class="form-input form-input-sm kb-search" placeholder="Search commands…" aria-label="Search commands" value="${escAttr(this.searchQuery)}" />
        <span class="kb-count">${this.filteredCommands.length} commands</span>
      </div>
      <div class="kb-viewer-body">
        <div class="kb-command-list" role="listbox" aria-label="Knowledge base commands">
          ${this.categories.map((cat) => this.renderCategory(cat)).join("")}
        </div>
        <div class="kb-command-detail" id="kb-command-detail">
          ${this.renderDetailPanel()}
        </div>
      </div>
    `;

    this.bindEvents();

    const nextList = this.container.querySelector<HTMLElement>(".kb-command-list");
    if (nextList) nextList.scrollTop = scrollTop;
    if (hadRowFocus) {
      this.container.querySelector<HTMLElement>(".kb-command-selected")
        ?.focus({ preventScroll: true });
    }
  }

  /** Deep-link: select a command by name so the detail panel shows it. */
  selectCommandByName(name: string): boolean {
    if (!this.commands.some((c) => c.name === name)) return false;
    // Clearing an active query changes the list content; without one the list
    // is the same and must keep its offset.
    const hadSearch = this.searchQuery !== "";
    this.searchQuery = "";
    this.applyFilter();
    const idx = this.filteredCommands.findIndex((c) => c.name === name);
    this.selectedIndex = idx;
    this.selectedCommand = this.filteredCommands[idx];
    this.editing = false;
    this.render({ resetScroll: hadSearch });
    // The deep link may pick a row outside the kept offset. `nearest` leaves an
    // already-visible row where it is, so the list only moves when it must.
    this.scrollSelectedIntoView();
    return true;
  }

  /** Switch the displayed platform (driven by the nav panel). */
  setPlatform(platform: string) {
    if (!this.platforms.includes(platform) || platform === this.selectedPlatform) return;
    this.selectedPlatform = platform;
    this.editing = false;
    void this.loadPlatform();
  }

  private renderDetailPanel(): string {
    if (this.editing && this.selectedCommand) {
      return this.renderEditForm();
    }
    if (!this.selectedCommand) {
      return '<div class="sb-placeholder">Select a command to view details</div>';
    }
    const sidebar = new SidebarContent();
    const cmd = this.selectedCommand;
    const isOverride = !!cmd.overrides;
    const disabled = cmd.disabled === true;
    const toggleLabel = disabled ? "Enable command" : "Ignore command";
    const actions = `
      <div class="cmd-actions">
        <button class="btn-icon kb-btn-edit" id="kb-cmd-edit-btn" aria-label="Edit command" title="Edit command">${icons.pencil}</button>
        <button class="btn-icon kb-btn-ignore" id="kb-cmd-ignore-btn" aria-label="${toggleLabel}" aria-pressed="${disabled}" title="${disabled ? "Enable this command in suggestions" : "Disable this command from suggestions"}">${disabled ? icons.check : icons.eyeOff}</button>
        <button class="btn-icon kb-btn-delete" id="kb-cmd-delete-btn" aria-label="${isOverride ? "Restore built-in version" : "Delete command"}" title="${isOverride ? "Restore built-in version" : "Delete command"}">${icons.trash}</button>
      </div>
    `;
    return `
      ${disabled ? `<div class="kb-override-note" role="status" aria-live="polite" aria-atomic="true">Disabled from suggestions — still in the KB, not offered by ghost text or the dropdown.</div>` : ""}
      ${isOverride ? `<div class="kb-override-note">This is your custom version — it overrides the built-in KB entry with the same name. Deleting it restores the built-in version.</div>` : ""}
      ${sidebar.render(cmd, this.platformIndex?.reference_url ?? null, actions)}
    `;
  }

  private renderEditForm(): string {
    const cmd = this.selectedCommand;
    if (!cmd) return "";
    return `
      <div class="kb-edit-form">
        <h3 style="margin-bottom:12px">Edit command</h3>
        <label class="kb-edit-field">
          <span>Name</span>
          <input type="text" class="form-input" id="kb-edit-name" value="${escAttr(this.editName)}" />
        </label>
        <label class="kb-edit-field">
          <span>Syntax</span>
          <input type="text" class="form-input" id="kb-edit-syntax" value="${escAttr(this.editSyntax)}" />
        </label>
        <label class="kb-edit-field">
          <span>Description</span>
          <textarea class="form-input" id="kb-edit-desc" rows="3">${escHtml(this.editDescription)}</textarea>
        </label>
        <label class="kb-edit-field">
          <span>Mode</span>
          <input type="text" class="form-input" id="kb-edit-mode" value="${escAttr(this.editMode)}" />
        </label>
        <label class="kb-edit-field">
          <span>Aliases (comma-separated)</span>
          <input type="text" class="form-input" id="kb-edit-aliases" value="${escAttr(this.editAliases)}" />
        </label>
        <label class="kb-edit-field">
          <span>Tags (comma-separated)</span>
          <input type="text" class="form-input" id="kb-edit-tags" value="${escAttr(this.editTags)}" />
        </label>
        <label class="kb-edit-field">
          <span>Tokens (JSON array — empty for legacy)</span>
          <textarea class="form-input" id="kb-edit-tokens" rows="4" placeholder='[{"lit":"show ip interface"},{"choice":["brief"],"optional":true}]'>${escHtml(this.editTokensJson)}</textarea>
        </label>
        <label class="kb-edit-field kb-edit-row">
          <span>Order</span>
          <select class="form-input" id="kb-edit-order">
            <option value="fixed"${this.editOrder === "fixed" ? " selected" : ""}>fixed</option>
            <option value="flags-anywhere"${this.editOrder === "flags-anywhere" ? " selected" : ""}>flags-anywhere</option>
            <option value="free"${this.editOrder === "free" ? " selected" : ""}>free</option>
          </select>
        </label>
        <label class="kb-edit-field kb-edit-row">
          <span>Negatable</span>
          <input type="checkbox" id="kb-edit-negatable" ${this.editNegatable ? "checked" : ""} />
        </label>
        <div class="form-actions">
          <button class="btn-text" id="kb-edit-cancel-btn">Cancel</button>
          <button class="btn-primary" id="kb-edit-save-btn" ${this.saving ? 'disabled' : ''}>
            ${this.saving ? "Saving…" : "Save changes"}
          </button>
        </div>
        <div class="kb-edit-errors" id="kb-edit-errors" role="alert"></div>
      </div>
    `;
  }

  private renderCategory(category: KbCategory): string {
    const filteredCatCommands = category.commands.filter((cmd) => this.matchesQuery(cmd));

    if (filteredCatCommands.length === 0) return "";

    return `
      <div class="kb-category">
        <div class="kb-category-header">${escHtml(category.name)} (${filteredCatCommands.length})</div>
        ${filteredCatCommands
          .map((cmd) => {
            const globalIndex = this.filteredCommands.indexOf(cmd);
            const selected = globalIndex === this.selectedIndex;
            const disabled = cmd.disabled === true;
            return `
          <div class="kb-command-item${selected ? " kb-command-selected" : ""}${disabled ? " kb-command-ignored" : ""}" data-index="${globalIndex}"
               role="option" tabindex="0" aria-selected="${selected}">
            <span class="kb-command-name">${escHtml(cmd.name)}${disabled ? `<span class="visually-hidden"> — disabled from suggestions</span>` : ""}</span>
            <span class="kb-command-mode">${escHtml(formatMode(cmd.mode))}</span>
          </div>
        `;
          })
          .join("")}
      </div>
    `;
  }

  private bindEvents() {
    if (!this.container) return;

    // Search
    this.container.querySelector("#kb-search")?.addEventListener("input", (e) => {
      this.searchQuery = (e.target as HTMLInputElement).value;
      this.applyFilter();
      // A new query is different list content; start it at the top.
      this.render({ resetScroll: true });
      const searchInput = this.container?.querySelector("#kb-search") as HTMLInputElement;
      if (searchInput) {
        searchInput.focus();
        const len = searchInput.value.length;
        searchInput.setSelectionRange(len, len);
      }
    });

    // Command items
    this.container.querySelectorAll(".kb-command-item").forEach((el) => {
      el.addEventListener("click", () => {
        const index = parseInt((el as HTMLElement).dataset.index ?? "0", 10);
        this.selectedIndex = index;
        this.selectedCommand = this.filteredCommands[index] ?? null;
        this.editing = false;
        this.render();
      });
      el.addEventListener("keydown", (e) => {
        if ((e as KeyboardEvent).key === "Enter" || (e as KeyboardEvent).key === " ") {
          e.preventDefault();
          (el as HTMLElement).click();
        }
      });
    });

    // Edit button
    document.getElementById("kb-cmd-edit-btn")?.addEventListener("click", () => this.startEdit());

    // Delete button
    document.getElementById("kb-cmd-delete-btn")?.addEventListener("click", () => this.promptDelete());

    // Disable/enable toggle (non-destructive — no confirm)
    document.getElementById("kb-cmd-ignore-btn")?.addEventListener("click", () => void this.toggleCommandDisabled());

    // Copy buttons on example rows
    if (this.container) wireExampleCopy(this.container);

    // Platform reference link in the detail footer
    if (this.container) wireReferenceLink(this.container);

    // Edit form: save
    document.getElementById("kb-edit-save-btn")?.addEventListener("click", () => this.saveEdit());

    // Edit form: cancel
    document.getElementById("kb-edit-cancel-btn")?.addEventListener("click", () => {
      this.editing = false;
      this.render();
    });

    // Keyboard navigation. render() runs on every selection, so replace the
    // previous document listener instead of stacking one per render.
    if (this._keyHandler) document.removeEventListener("keydown", this._keyHandler);
    this._keyHandler = (e: KeyboardEvent) => this.handleKey(e);
    document.addEventListener("keydown", this._keyHandler);
  }

  private _keyHandler: ((e: KeyboardEvent) => void) | null = null;

  private handleKey(e: KeyboardEvent) {
    // Ignore when the KB view is hidden or focus is outside this dialog
    // (e.g. global search in the title bar). Without this, arrow keys in
    // global search also trigger a full re-render here → progressive freeze.
    if (!this.container || this.container.offsetParent === null) return;
    const ae = document.activeElement;
    if (ae instanceof HTMLElement && ae !== document.body && !this.container.contains(ae)) return;
    if (this.editing) {
      if (e.key === "Escape") {
        e.preventDefault();
        this.editing = false;
        this.render();
      }
      return;
    }
    switch (e.key) {
      case "Escape":
        e.preventDefault();
        this.close();
        break;
      case "ArrowDown":
      case "ArrowUp":
        e.preventDefault();
        moveListItem(this.filteredCommands.length, this.selectedIndex, (i) => {
          this.selectedIndex = i;
          this.selectedCommand = this.filteredCommands[i];
          this.render();
          this.scrollSelectedIntoView();
        }, e.key === "ArrowDown" ? 1 : -1, false);
        break;
    }
  }

  private scrollSelectedIntoView() {
    const el = this.container?.querySelector(".kb-command-selected");
    // jsdom has no layout engine, so there is no scroll container to move.
    el?.scrollIntoView?.({ block: "nearest" });
  }

  private startEdit() {
    const cmd = this.selectedCommand;
    if (!cmd) return;
    this.editCategory = cmd.category;
    this.editName = cmd.name;
    this.editSyntax = cmd.syntax;
    this.editDescription = cmd.description;
    this.editMode = cmd.mode;
    this.editAliases = cmd.aliases.join(", ");
    this.editTags = cmd.tags.join(", ");
    // Phase 5.8: prefill token fields from the existing command.
    this.editTokensJson = cmd.tokens && cmd.tokens.length > 0
      ? JSON.stringify(cmd.tokens, null, 2)
      : "";
    this.editOrder = cmd.order ?? "fixed";
    this.editNegatable = !!cmd.negatable;
    this.editing = true;
    this.saving = false;
    this.render();
  }

  private promptDelete() {
    const cmd = this.selectedCommand;
    if (!cmd) return;
    const isOverride = !!cmd.overrides;
    const name = cmd.name;
    confirmDialog({
      title: isOverride ? "Restore built-in version" : "Delete command",
      message: isOverride
        ? `Delete your custom version of <strong>${escHtml(name)}</strong>? The built-in KB entry will be shown again.`
        : `Delete <strong>${escHtml(name)}</strong>?<br/>This cannot be undone.`,
      confirmLabel: isOverride ? "Restore built-in" : "Delete",
      destructive: true,
      onConfirm: () => void this.confirmDelete(name),
    });
  }

  private async toggleCommandDisabled() {
    const cmd = this.selectedCommand;
    if (!cmd) return;
    const name = cmd.name;
    try {
      if (cmd.disabled) {
        await enableKbCommand(this.selectedPlatform, name);
      } else {
        await disableKbCommand(this.selectedPlatform, name);
      }
      await this.reloadAfterToggle(name);
    } catch (e) {
      const detailEl = this.container?.querySelector("#kb-command-detail");
      if (detailEl) {
        detailEl.innerHTML = `<div class="kb-edit-errors">Updating command failed: ${escHtml(String(e))}</div>`;
      }
    }
  }

  /**
   * Re-fetch commands after a disable/enable without losing the selected
   * command, the search query, the list scroll position or keyboard focus.
   * The command keeps its category and position, so the index is stable.
   */
  private async reloadAfterToggle(name: string) {
    const listEl = this.container?.querySelector<HTMLElement>(".kb-command-list");
    const scrollTop = listEl?.scrollTop ?? 0;
    const commands = await getAllKbCommands(this.selectedPlatform);
    // A slow fetch must not replace the selection of an active edit draft or a
    // command the user picked while the toggle was in flight. Only restore the
    // toggled command when it still owns the selection.
    if (this.editing) return;
    const ownsSelection = this.selectedCommand?.name === name;
    const selectedName = this.selectedCommand?.name;
    this.commands = commands;
    void refreshValidation(this.selectedPlatform);
    this.categorizeCommands();
    this.applyFilter(ownsSelection ? name : selectedName);
    this.render();
    if (!ownsSelection) return;
    const newList = this.container?.querySelector<HTMLElement>(".kb-command-list");
    if (newList) newList.scrollTop = scrollTop;
    this.container?.querySelector<HTMLElement>("#kb-cmd-ignore-btn")?.focus();
  }

  private async saveEdit() {
    const nameInput = document.getElementById("kb-edit-name") as HTMLInputElement;
    const syntaxInput = document.getElementById("kb-edit-syntax") as HTMLInputElement;
    const descInput = document.getElementById("kb-edit-desc") as HTMLTextAreaElement;
    const modeInput = document.getElementById("kb-edit-mode") as HTMLInputElement;
    const aliasesInput = document.getElementById("kb-edit-aliases") as HTMLInputElement;
    const tagsInput = document.getElementById("kb-edit-tags") as HTMLInputElement;
    const tokensInput = document.getElementById("kb-edit-tokens") as HTMLTextAreaElement;
    const orderSelect = document.getElementById("kb-edit-order") as HTMLSelectElement;
    const negatableInput = document.getElementById("kb-edit-negatable") as HTMLInputElement;
    const errEl = document.getElementById("kb-edit-errors");

    if (!nameInput || !syntaxInput || !descInput || !modeInput) return;

    const name = nameInput.value.trim();
    if (!name) {
      if (errEl) errEl.textContent = "Name is required";
      return;
    }

    // Phase 5.8: validate tokens JSON before save (cheap client-side check).
    const tokensJson = tokensInput?.value.trim() ?? "";
    if (tokensJson) {
      try {
        JSON.parse(tokensJson);
      } catch (e) {
        if (errEl) errEl.textContent = `Tokens JSON invalid: ${e}`;
        return;
      }
    }

    this.saving = true;
    this.render();

    const aliases = aliasesInput?.value.split(",").map(a => a.trim()).filter(a => a) ?? [];
    const tags = tagsInput?.value.split(",").map(t => t.trim()).filter(t => t) ?? [];
    const category = this.editCategory || "general";
    const order = (orderSelect?.value ?? "fixed") as "fixed" | "flags-anywhere" | "free";

    let issues: KbValidationIssue[] | null = null;
    let failure: string | null = null;
    try {
      issues = await saveKbCommand(
        this.selectedPlatform,
        category,
        name,
        syntaxInput.value.trim(),
        descInput.value.trim(),
        modeInput.value.trim(),
        aliases,
        tags,
        tokensJson || undefined,
        order,
        !!negatableInput?.checked,
      );
      if (issues && issues.length > 0) {
        // Validator refused the save — keep the form open and show each issue.
        this.saving = false;
        this.render();
      } else {
        this.editing = false;
        // Reload the platform with updated data
        await this.loadPlatform();
      }
    } catch (e) {
      failure = `Save failed: ${e}`;
      this.saving = false;
      this.render();
    }
    const el = document.getElementById("kb-edit-errors");
    if (!el) return;
    if (issues && issues.length > 0) el.innerHTML = issues.map(i => `<div>${escHtml(i.message)}</div>`).join("");
    else if (failure !== null) el.textContent = failure;
    else el.textContent = "";
  }

  private async confirmDelete(cmdName: string) {
    const category = this.selectedCommand?.category || "general";
    const overrides = !!this.selectedCommand?.overrides;

    try {
      await deleteKbCommand(this.selectedPlatform, category, cmdName, overrides);
      this.selectedCommand = null;
      // Reload the platform
      await this.loadPlatform();
    } catch (e) {
      this.render();
      // Render error inline
      const detailEl = this.container?.querySelector("#kb-command-detail");
      if (detailEl) {
        detailEl.innerHTML = `<div class="kb-edit-errors">Delete failed: ${escHtml(String(e))}</div>`;
      }
    }
  }

  private close() {
    if (this._keyHandler) {
      document.removeEventListener("keydown", this._keyHandler);
      this._keyHandler = null;
    }
    if (this.container) {
      this.container.innerHTML = "";
    }
  }

}
