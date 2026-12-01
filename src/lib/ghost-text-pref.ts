/**
 * The inline ghost-text preference, independent of the dropdown auto-show
 * (`comnd-suggestions`). Both are persisted in Web Storage and sync across
 * open sessions through window events, like the other terminal preferences.
 *
 * Default: off for a clean profile, on for an existing one. The current build
 * has always drawn ghost text, so an upgrade must not silently turn it off.
 * The profile is "existing" when it already carries another `comnd-*`
 * preference. The App constructor writes `comnd-theme` on every launch, so any
 * install that has started before matches — which is why seeding runs in the
 * launch seam before the App is constructed.
 */

import { readStorage, storedKeys, writeStorage } from "./storage";

export const GHOST_TEXT_KEY = "comnd-ghost-text";

const COMND_PREFIX = "comnd-";

export interface GhostTextSeedDeps {
  read?: (key: string) => string | null;
  keys?: () => string[];
  write?: (key: string, value: string) => void;
}

/** Persisted value, or false when absent/unreadable (the clean-profile default). */
export function getGhostTextEnabled(): boolean {
  return readStorage(GHOST_TEXT_KEY) === "1";
}

export function setGhostTextEnabled(enabled: boolean): void {
  writeStorage(GHOST_TEXT_KEY, enabled ? "1" : "0");
  window.dispatchEvent(new CustomEvent("comnd:ghost-text", { detail: enabled }));
}

/**
 * Decide the preference once, on the launch where the key is absent. An
 * existing profile keeps today's always-on ghost text; a clean profile starts
 * with it off. A present value is never rewritten.
 */
export function seedGhostTextPreference(deps: GhostTextSeedDeps = {}): boolean {
  const read = deps.read ?? readStorage;
  const keys = deps.keys ?? storedKeys;
  const write = deps.write ?? writeStorage;

  const stored = read(GHOST_TEXT_KEY);
  if (stored === "1" || stored === "0") return stored === "1";

  const existingProfile = keys().some(
    (key) => key !== GHOST_TEXT_KEY && key.startsWith(COMND_PREFIX),
  );
  write(GHOST_TEXT_KEY, existingProfile ? "1" : "0");
  return existingProfile;
}
