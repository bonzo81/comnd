/**
 * Suggestion-box placement preference — persisted in Web Storage.
 *
 * `cursor` aligns the list to the cursor column, so it moves with the typed
 * text. `fixed` keeps it against the terminal's left edge. Vertical placement
 * is the same either way: the list opens below the cursor row and flips above
 * it when the space below is short (docs/specs/05-suggestion-engine.md).
 */

import { readStorage, writeStorage } from "./storage";

export type DropdownPosition = "cursor" | "fixed";

const POSITION_KEY = "comnd-dropdown-position";

export function getDropdownPosition(): DropdownPosition {
  return readStorage(POSITION_KEY) === "fixed" ? "fixed" : "cursor";
}

export function setDropdownPosition(position: DropdownPosition): void {
  writeStorage(POSITION_KEY, position);
  window.dispatchEvent(new CustomEvent("comnd:dropdown-position", { detail: position }));
}
