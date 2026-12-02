/**
 * Dropdown — suggestion list with keyboard navigation
 * Positioned near the terminal cursor. Max 8 visible items.
 *
 * Phase 3: rows show a tokenized suffix (remaining tokens) with the current
 * token highlighted. For `choice` tokens, the dropdown switches into a
 * "choice mode" where rows are the choice options instead of commands. See
 * docs/plans/010-plan-kb-token-engine.md § 3.2.
 */

import { SuggestionResult, Command, ghostPayloadFor } from "./suggestion-engine";
import { GhostPayload } from "./ghost-text";
import { escHtml } from "./format";
import { renderToken, isChoice as isChoiceTok, isLit } from "./tokens";
import { moveListItem } from "./listbox-nav";
import {
  layoutDropdown,
  MAX_ROWS,
  READING_COMFORT_MAX_ROWS,
} from "./dropdown-position";
import { getDropdownPosition } from "./dropdown-prefs";

export type AcceptFn = (command: Command, payload: GhostPayload | null) => void;

/** Cursor cell and grid metrics for anchoring the list; supplied by the view. */
export interface DropdownAnchor {
  /** Cursor cell inside the terminal viewport. */
  col: number;
  row: number;
  /** Cell size, px. */
  cellWidth: number;
  cellHeight: number;
  /** Terminal grid box, px. */
  containerWidth: number;
  containerHeight: number;
  /** Grid origin inside the dropdown's positioning container, px. */
  originX?: number;
  originY?: number;
}

export interface DropdownOptions {
  /**
   * Live anchor for positioning. Absent in unit tests, where jsdom has no
   * layout, and in any caller that only renders rows.
   */
  anchor?: () => DropdownAnchor | null;
  /**
   * The highlighted command changed — open, re-query, arrow move or hover.
   * Choice mode reports the parent command (the rows are token words, not
   * commands). Never fired from hide(): closing keeps the last subject.
   */
  onSelectionChange?: (command: Command) => void;
}

/** Space between the cursor row and the list, px (--space-0-5). */
const LIST_GAP_PX = 2;

interface ChoiceMode {
  options: string[];
  descriptions?: Record<string, string>;
  /** The partially typed current word, from the live token match. */
  typed: string;
}

export class Dropdown {
  private container: HTMLElement;
  private el: HTMLDivElement;
  private items: SuggestionResult[] = [];
  private selectedIndex = 0;
  private _visible = false;
  private onAccept: AcceptFn;
  private currentPrefix = "";
  private anchor?: () => DropdownAnchor | null;
  private onSelectionChange?: (command: Command) => void;
  /** Last subject reported, so re-queries and repeat hovers stay quiet. */
  private reportedItem: SuggestionResult | null = null;
  private reportedIndex = -1;

  /** When non-null, the dropdown shows choice options instead of commands. */
  private choiceMode: ChoiceMode | null = null;

  constructor(container: HTMLElement, onAccept: AcceptFn, options: DropdownOptions = {}) {
    this.container = container;
    this.onAccept = onAccept;
    this.anchor = options.anchor;
    this.onSelectionChange = options.onSelectionChange;

    this.el = document.createElement("div");
    this.el.className = "suggestion-dropdown";
    this.el.style.display = "none";
    this.container.appendChild(this.el);
  }

  /** Show the dropdown with results */
  show(results: SuggestionResult[], prefix: string) {
    const opening = !this._visible;
    this.items = results;
    this.currentPrefix = prefix;
    this.choiceMode = this.deriveChoiceMode(results);
    this.selectedIndex = this.choiceMode ? firstCompatibleIndex(this.choiceMode) : 0;
    this._pendingPayload = null;
    this.reportedItem = null;
    this.reportedIndex = -1;
    this._visible = true;
    // Shown before rendering: while display is none the dropdown has no
    // layout, so choice mode would scroll to a row it cannot measure.
    this.el.style.display = "block";
    if (this.choiceMode) this.renderChoice();
    else this.render();
    this.reportSelection();
    // Rise in on the closed→open edge only; updateResults() re-renders while
    // open and must stay still. hide() clears the class, so a later open
    // animates again without a forced reflow.
    if (opening) this.el.classList.add("suggestion-dropdown--enter");
  }

  /** Hide the dropdown */
  hide() {
    this._visible = false;
    this.choiceMode = null;
    // No selection report here: the panel keeps the last highlighted command
    // until the prompt advances or a new query starts.
    this.el.style.display = "none";
    this.el.classList.remove("suggestion-dropdown--enter", "suggestion-dropdown--above");
    // Position is recomputed on every show; drop the inline geometry so a
    // stale cap or side cannot linger if a later show runs without an anchor.
    this.el.style.removeProperty("top");
    this.el.style.removeProperty("left");
    this.el.style.removeProperty("max-height");
  }

  /** Is the dropdown currently visible? */
  isVisible(): boolean {
    return this._visible;
  }

  /**
   * Re-anchor the open list to the cursor. The terminal calls this when the
   * grid resizes or output moves the prompt; content changes re-anchor in
   * render(). A hidden list has nothing to place.
   */
  reposition(): void {
    if (!this._visible) return;
    this.position();
    // A tighter cap can shrink the visible window under the selected row.
    this.scrollSelectedIntoView();
  }

  /**
   * Update results (e.g. when user types more). Pass the text the results were
   * matched against so the row highlight grows with the typed name — without
   * it the prefix stays frozen at whatever was typed when the dropdown opened.
   */
  updateResults(results: SuggestionResult[], prefix?: string) {
    this.items = results;
    if (prefix !== undefined) this.currentPrefix = prefix;
    if (results.length === 0) {
      this.hide();
      return;
    }

    const next = this.deriveChoiceMode(results);
    const prevOptions = this.choiceMode?.options;

    this.choiceMode = next;
    if (next) {
      // Typing the partial word leaves the options unchanged — keep the
      // arrow-key position as long as the row can still complete that word.
      const keep = !!prevOptions
        && sameOptionsInOrder(next.options, prevOptions)
        && isCompatible(next, this.selectedIndex);
      this.selectedIndex = keep ? this.selectedIndex : firstCompatibleIndex(next);
      this.renderChoice();
      this.reportSelection();
      return;
    }

    this.selectedIndex = Math.min(this.selectedIndex, results.length - 1);
    this.render();
    this.reportSelection();
  }

  /**
   * Choice mode is derived from the results the dropdown already receives:
   * the top result's current token is a `choice` and its words become the
   * rows (docs/plans/010-plan-kb-token-engine.md § 3.2, MVP simplification).
   * Rows are never filtered by the typed word; only the selection skips rows
   * that word cannot complete to.
   */
  private deriveChoiceMode(results: SuggestionResult[]): ChoiceMode | null {
    const top = results[0];
    const tm = top?.tokenMatch;
    if (!top || !tm) return null;
    const tok = top.command.tokens?.[tm.currentTokenIndex];
    if (!tok || !isChoiceTok(tok)) return null;
    const mode: ChoiceMode = {
      options: tok.choice,
      descriptions: tok.descriptions,
      typed: tm.currentTokenInput ?? "",
    };
    // Staying in choice mode with nothing selectable would leave Tab with no
    // row to merge, so fall back to the command rows instead.
    return compatibleIndexes(mode).length > 0 ? mode : null;
  }

  /** Move selection up */
  moveUp() {
    this.move(-1);
  }

  /** Move selection down */
  moveDown() {
    this.move(1);
  }

  private move(delta: number) {
    if (this.choiceMode) {
      const compat = compatibleIndexes(this.choiceMode);
      if (compat.length === 0) return;
      const pos = compat.indexOf(this.selectedIndex);
      const step = pos < 0 ? 0 : (pos + delta + compat.length) % compat.length;
      this.selectedIndex = compat[step];
      this.paintSelection();
      this.scrollSelectedIntoView();
      this.reportSelection();
      return;
    }
    moveListItem(this.items.length, this.selectedIndex, (i) => {
      this.selectedIndex = i;
      this.paintSelection();
      this.scrollSelectedIntoView();
      this.reportSelection();
    }, delta);
  }

  /**
   * Hover selects the row under the pointer without accepting it. Selection is
   * repainted in place rather than re-rendered: replacing the list under a
   * stationary pointer would re-fire `mouseenter` on the fresh row, and an
   * engine that reports that boundary event could undo the row the user chose.
   */
  private hoverSelect(index: number): void {
    if (this.choiceMode) {
      if (!isCompatible(this.choiceMode, index)) return;
    } else if (!this.items[index]) {
      return;
    }
    if (index === this.selectedIndex) return;
    this.selectedIndex = index;
    this.paintSelection();
    this.scrollSelectedIntoView();
    this.reportSelection();
  }

  /**
   * Move the `selected` class between the existing rows. Arrow keys use this
   * too: a re-render would put new nodes under a resting pointer and could
   * hand the selection back to whichever row the pointer sits over.
   */
  private paintSelection(): void {
    this.el.querySelectorAll<HTMLElement>(".suggestion-item").forEach((row) => {
      const idx = parseInt(row.dataset.index ?? "0", 10);
      row.classList.toggle("selected", idx === this.selectedIndex);
    });
  }

  /**
   * The one place the highlighted subject is announced. Re-queries hand back
   * fresh result objects, so identity plus row index is enough to stay quiet
   * when nothing actually moved. Choice mode reports the parent command: its
   * rows are token words, not commands.
   */
  private reportSelection(): void {
    const item = this.choiceMode ? this.items[0] : this.items[this.selectedIndex];
    if (!item) return;
    // Choice rows change the highlighted row without changing the subject, so
    // the row index is part of the key in both modes.
    const index = this.selectedIndex;
    if (item === this.reportedItem && index === this.reportedIndex) return;
    this.reportedItem = item;
    this.reportedIndex = index;
    this.onSelectionChange?.(item.command);
  }

  /**
   * Get the currently selected result + its ghost payload (for accept).
   * In choice mode, returns the top command with a `choice` payload.
   */
  getSelected(): SuggestionResult | null {
    if (!this._visible) return null;
    if (this.choiceMode) {
      const top = this.items[0];
      if (!top) return null;
      const pick = this.choiceMode.options[this.selectedIndex] ?? "";
      this._pendingPayload = {
        kind: "choice",
        options: this.choiceMode.options,
        pick: this.mergeChoiceRemainder(pick),
      };
      return top;
    }
    this._pendingPayload = null;
    if (this.items.length === 0) return null;
    return this.items[this.selectedIndex] ?? null;
  }

  /**
   * Remainder to send for a choice pick, merged with the partially typed
   * word. The token match carries the live word; `currentPrefix` is frozen
   * when the dropdown opens, so it is only a fallback.
   */
  private mergeChoiceRemainder(pick: string): string {
    const typed = this.choiceMode?.typed
      ?? this.items[0]?.tokenMatch?.currentTokenInput
      ?? this.currentPrefix.match(/\S*$/)?.[0]
      ?? "";
    return typed && pick.toLowerCase().startsWith(typed.toLowerCase())
      ? pick.substring(typed.length)
      : pick;
  }

  private _pendingPayload: GhostPayload | null = null;

  /** Payload to send on accept (set by getSelected in choice mode). */
  getSelectedPayload(): GhostPayload | null {
    const p = this._pendingPayload;
    this._pendingPayload = null;
    return p;
  }

  /** Clean up DOM */
  destroy() {
    this.el.remove();
    this.reportedItem = null;
    this.reportedIndex = -1;
  }

  private render() {
    const maxVisible = MAX_ROWS;
    const visibleItems = this.items.slice(0, maxVisible);
    this.el.classList.remove("choice-mode");

    this.el.innerHTML = visibleItems.map((item, i) => {
      const isSelected = i === this.selectedIndex;
      // Prefix results (sudo X / tmsh X) matched the stripped remainder — the
      // raw input (with "sudo ") never prefix-matches the name, so skip
      // highlight for those rows.
      const hl = item.prefix ? "" : this.currentPrefix;
      const name = this.highlightPrefix(item.command.name, hl);
      const category = item.command.category;
      const suffix = this.tokenSuffix(item);
      // docs/10 § Part 2: "custom" tag when this command overrides a bundled
      // entry with the same name.
      const customBadge = item.command.overrides ? customBadgeHtml() : "";
      return `<div class="suggestion-item${isSelected ? " selected" : ""}" data-index="${i}">
        <span class="suggestion-name">${name}${customBadge}</span>
        <span class="token-suffix">${suffix}</span>
        <span class="suggestion-category">${escHtml(category)}</span>
      </div>`;
    }).join("");

    // Scroll indicator
    if (this.items.length > maxVisible) {
      this.el.innerHTML += `<div class="scroll-indicator">+${this.items.length - maxVisible} more</div>`;
    }

    // Click handlers
    this.el.querySelectorAll(".suggestion-item").forEach((el) => {
      const row = el as HTMLElement;
      row.addEventListener("mouseenter", () => {
        this.hoverSelect(parseInt(row.dataset.index ?? "0", 10));
      });
      el.addEventListener("click", () => {
        const idx = parseInt(row.dataset.index ?? "0", 10);
        if (this.items[idx]) {
          this.selectedIndex = idx;
          this.acceptCurrent();
        }
      });
    });

    this.position();
    // A capped list is scrollable in every mode, so the selection Tab would
    // accept must be the one on screen.
    this.scrollSelectedIntoView();
  }

  /**
   * Place the list against the cursor cell. The cursor row is never covered:
   * the list opens one row under it, or flips above and bottom-anchors there
   * when the space below cannot hold the rows. Everything is measured live, so
   * a resize, a scroll or output that moves the prompt re-anchors the list.
   */
  private position(): void {
    const anchor = this.anchor?.();
    if (!anchor) return;
    const rows = this.el.querySelectorAll(".suggestion-item").length;
    const listWidth = this.el.offsetWidth;
    const row = this.el.querySelector<HTMLElement>(".suggestion-item");
    const rowHeight = row?.offsetHeight || anchor.cellHeight;
    if (rows === 0 || listWidth <= 0 || !(rowHeight > 0)
      || !(anchor.cellWidth > 0) || !(anchor.cellHeight > 0)
      || !(anchor.containerWidth > 0) || !(anchor.containerHeight > 0)) {
      return;
    }

    const maxRows = document.documentElement.dataset.readingComfort === "on"
      ? READING_COMFORT_MAX_ROWS
      : MAX_ROWS;
    // "Fixed left" is the same vertical placement with the column pinned to
    // the grid's left edge; "follow cursor" tracks the typed text.
    const followCursor = getDropdownPosition() === "cursor";
    const layout = layoutDropdown({
      cursorCol: followCursor ? anchor.col : 0,
      cursorRow: anchor.row,
      cellWidth: anchor.cellWidth,
      cellHeight: anchor.cellHeight,
      containerWidth: anchor.containerWidth,
      containerHeight: anchor.containerHeight,
      listWidth,
      requestedRows: rows,
      rowHeight,
      maxRows,
      gap: LIST_GAP_PX,
      extraHeight: this.chromeHeight(),
      originX: anchor.originX,
      originY: anchor.originY,
    });

    this.el.style.left = `${layout.left}px`;
    this.el.style.top = `${layout.top}px`;
    // Only cap when the chosen side is tighter than the list; otherwise the
    // sheet's own 8 / 5-row token caps stay in charge.
    if (layout.clipped) this.el.style.maxHeight = `${layout.maxHeight}px`;
    else this.el.style.removeProperty("max-height");
    this.el.classList.toggle("suggestion-dropdown--above", layout.side === "above");
  }

  /**
   * Height the list occupies outside its rows: the choice-mode header, the
   * "more" indicator and the 1px borders. Reserved in the placement maths so a
   * list flipped above the cursor does not overlap the cursor row by that much.
   */
  private chromeHeight(): number {
    const part = (selector: string) =>
      this.el.querySelector<HTMLElement>(selector)?.offsetHeight ?? 0;
    const borders = Math.max(0, this.el.offsetHeight - this.el.clientHeight);
    return part(".choice-header") + part(".scroll-indicator") + borders;
  }

  private renderChoice() {
    const mode = this.choiceMode;
    if (!mode) return;
    const opts = mode.options;
    const descs = mode.descriptions;
    this.el.classList.add("choice-mode");
    // The badge describes the overriding command, not an option word, so it
    // is shown once above the rows instead of on each row.
    const header = this.items[0]?.command.overrides
      ? `<div class="choice-header">${customBadgeHtml()}</div>`
      : "";
    this.el.innerHTML = header + opts.map((opt, i) => {
      const isSelected = i === this.selectedIndex;
      // Rows the typed word cannot complete stay visible but are not
      // selectable — accepting one would append a different word to it.
      const disabled = !isCompatible(mode, i);
      return `<div class="suggestion-item choice-row${isSelected ? " selected" : ""}" data-index="${i}"${disabled ? ' aria-disabled="true"' : ""}>
        <span class="suggestion-name">${escHtml(opt)}</span>
        ${descs?.[opt] ? `<span class="choice-desc">${escHtml(descs[opt])}</span>` : ""}
      </div>`;
    }).join("");
    this.el.querySelectorAll(".choice-row").forEach((el) => {
      const idx = parseInt((el as HTMLElement).dataset.index ?? "0", 10);
      if (!isCompatible(mode, idx)) return;
      el.addEventListener("mouseenter", () => {
        this.hoverSelect(idx);
      });
      el.addEventListener("click", () => {
        this.selectedIndex = idx;
        this.acceptCurrent();
      });
    });
    // The side and height cap can change with the option count, so place the
    // list before clamping the selected row inside the new visible window.
    this.position();
    this.scrollSelectedIntoView();
  }

  /**
   * Keep the selected row inside the visible window. Choice mode renders every
   * option and a capped command list can be shorter than its rows, so arrow
   * keys can select below the fold; Tab must not accept a row the user cannot
   * see. The scroll position is left alone when the row already fits.
   */
  private scrollSelectedIntoView() {
    const sel = this.el.querySelector<HTMLElement>(".suggestion-item.selected");
    if (!sel) return;
    // The dropdown is positioned, so rows' offsetParent is the dropdown and
    // offsetTop is already a scroll-content coordinate.
    const top = sel.offsetTop;
    const bottom = top + sel.offsetHeight;
    if (top < this.el.scrollTop) this.el.scrollTop = top;
    else if (bottom > this.el.scrollTop + this.el.clientHeight) {
      this.el.scrollTop = bottom - this.el.clientHeight;
    }
  }

  /** Accept the current selection (command or choice option). */
  private acceptCurrent() {
    if (this.choiceMode) {
      const pick = this.choiceMode.options[this.selectedIndex] ?? "";
      const top = this.items[0];
      if (top) {
        this.onAccept(top.command, {
          kind: "choice",
          options: this.choiceMode.options,
          pick: this.mergeChoiceRemainder(pick),
        });
      }
    } else {
      const selected = this.items[this.selectedIndex];
      if (selected) {
        // Build payload for the selected command (same derivation as ghost).
        const payload = selected.tokenMatch ? ghostPayloadFor(selected.tokenMatch, selected.command) : null;
        this.onAccept(selected.command, payload);
      }
    }
    this.hide();
  }

  /**
   * Render the remaining tokens after the matched name as a tokenized suffix.
   * Literals plain, choices in brackets, variables in <>, current token
   * highlighted.
   */
  private tokenSuffix(item: SuggestionResult): string {
    const tm = item.tokenMatch;
    if (!tm) return "";
    const toks = item.command.tokens;
    if (!toks || toks.length === 0) return "";
    const currentIdx = tm.currentTokenIndex;
    // The row's title already spells the command name, so a hint that starts at
    // the name token repeats it ("scp scp [-r | -p …]"). That doubled length is
    // what then squeezed the title out of the row, so start after the name.
    const start = currentIdx === 0 && isLit(toks[0]) ? 1 : currentIdx;
    // Render from the current token onward.
    const parts: string[] = [];
    for (let i = start; i < toks.length; i++) {
      const t = toks[i];
      const isCurrent = i === currentIdx;
      parts.push(renderToken(t, { current: isCurrent, litWordIdx: tm.litWordIndex }));
    }
    return parts.join(" ");
  }

  private highlightPrefix(name: string, prefix: string): string {
    // The highlight covers however much of the name the typed line still
    // agrees with, so it grows with each character — including inside a
    // multi-word name ("show in" highlights "show in" of "show interfaces")
    // — and holds the whole name once the line moves on to arguments.
    const typed = prefix.trimEnd().toLowerCase();
    const lower = name.toLowerCase();
    let matched = 0;
    while (matched < typed.length && matched < lower.length && typed[matched] === lower[matched]) {
      matched++;
    }
    // Only a row that still agrees with everything typed so far is highlighted:
    // either the name continues the typed text, or the text has run past the
    // full name into its arguments.
    if (matched === 0 || (matched !== typed.length && matched !== lower.length)) {
      return escHtml(name);
    }
    return `<span class="prefix-match">${escHtml(name.substring(0, matched))}</span>${escHtml(name.substring(matched))}`;
  }
}

function sameOptionsInOrder(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((opt, i) => opt === b[i]);
}

/** "custom" tag for a command that overrides its bundled KB entry. */
function customBadgeHtml(): string {
  return `<span class="badge-custom" title="Overrides built-in KB entry — your version is shown">custom</span>`;
}

/** Can the partially typed word still complete to this option? */
function isCompatible(mode: ChoiceMode, index: number): boolean {
  const opt = mode.options[index];
  if (!opt) return false;
  return !mode.typed || opt.toLowerCase().startsWith(mode.typed.toLowerCase());
}

function compatibleIndexes(mode: ChoiceMode): number[] {
  return mode.options
    .map((_, i) => i)
    .filter((i) => isCompatible(mode, i));
}

function firstCompatibleIndex(mode: ChoiceMode): number {
  return compatibleIndexes(mode)[0] ?? 0;
}
