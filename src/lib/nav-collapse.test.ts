import { describe, expect, it } from "vitest";

import {
  NAV_COLLAPSED_KEY,
  navCollapsedFromStorage,
  navCollapsedToStorage,
} from "./nav-collapse";

describe("nav collapse persistence", () => {
  it("uses a stable storage key", () => {
    expect(NAV_COLLAPSED_KEY).toBe("comnd.nav.collapsed");
  });

  it("round-trips both states", () => {
    expect(navCollapsedFromStorage(navCollapsedToStorage(true))).toBe(true);
    expect(navCollapsedFromStorage(navCollapsedToStorage(false))).toBe(false);
  });

  it("treats missing or unknown values as expanded", () => {
    expect(navCollapsedFromStorage(null)).toBe(false);
    expect(navCollapsedFromStorage("")).toBe(false);
    expect(navCollapsedFromStorage("true")).toBe(false);
    expect(navCollapsedFromStorage("0")).toBe(false);
    expect(navCollapsedFromStorage("1")).toBe(true);
  });
});
