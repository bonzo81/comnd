/**
 * Persistence for the navigation panel's collapsed state (issue #287).
 *
 * The panel is session state like the nav width, but collapsed/expanded is a
 * workspace preference: a user who hides the nav expects it to stay hidden
 * after a reload. The same guarded Web Storage helper the nav panel already
 * uses for expanded folders keeps this out of the Rust config migration path.
 */

export const NAV_COLLAPSED_KEY = "comnd.nav.collapsed";

/** Anything other than the explicit collapsed marker means expanded. */
export function navCollapsedFromStorage(raw: string | null): boolean {
  return raw === "1";
}

export function navCollapsedToStorage(collapsed: boolean): string {
  return collapsed ? "1" : "0";
}
