/**
 * Launch seam. Presentational state that lives outside the App object is
 * applied here, before the first screen paints, then the app is constructed.
 * Kept out of main.ts so the launch path is testable — main.ts imports Tauri
 * and CSS and is excluded from coverage.
 *
 * Reading Comfort must be re-applied on every launch: the stored key survives
 * restarts but the `data-reading-comfort` attribute and `--text-scale` are
 * DOM-only (docs/specs/12-dyslexia-mode.md §Verification step 2). Calling
 * applyReadingComfort() when nothing is stored is a harmless DOM clear.
 *
 * Ghost text seeds here too, before the App constructor writes `comnd-theme`:
 * that first write is what makes an upgraded profile recognisable as existing.
 */

import { applyReadingComfort } from "./reading-comfort";
import { seedGhostTextPreference } from "./ghost-text-pref";

export function startApp(createApp: () => void): void {
  applyReadingComfort();
  seedGhostTextPreference();
  createApp();
}
