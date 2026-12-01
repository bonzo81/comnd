import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GHOST_TEXT_KEY,
  getGhostTextEnabled,
  seedGhostTextPreference,
  setGhostTextEnabled,
} from "./ghost-text-pref";
import { clearStorage, readStorage } from "./storage";

beforeEach(() => clearStorage());
afterEach(() => clearStorage());

describe("seedGhostTextPreference", () => {
  it("starts a clean profile with ghost text off", () => {
    const write = vi.fn();

    expect(seedGhostTextPreference({ read: () => null, keys: () => [], write })).toBe(false);
    expect(write).toHaveBeenCalledWith(GHOST_TEXT_KEY, "0");
  });

  it("keeps ghost text on for a profile that already carries Comnd data", () => {
    const write = vi.fn();
    const keys = vi.fn(() => ["comnd-theme", "comnd-timestamps"]);

    expect(seedGhostTextPreference({ read: () => null, keys, write })).toBe(true);
    expect(write).toHaveBeenCalledWith(GHOST_TEXT_KEY, "1");
  });

  it("ignores unrelated keys and the ghost key itself when deciding", () => {
    const write = vi.fn();
    const keys = vi.fn(() => ["view-state", GHOST_TEXT_KEY]);

    expect(seedGhostTextPreference({ read: () => null, keys, write })).toBe(false);
    expect(write).toHaveBeenCalledWith(GHOST_TEXT_KEY, "0");
  });

  it("never rewrites a stored value", () => {
    const write = vi.fn();
    const keys = vi.fn(() => ["comnd-theme"]);

    expect(seedGhostTextPreference({ read: () => "0", keys, write })).toBe(false);
    expect(seedGhostTextPreference({ read: () => "1", keys, write })).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
  });

  it("re-seeds a corrupt stored value", () => {
    const write = vi.fn();

    expect(seedGhostTextPreference({ read: () => "true", keys: () => [], write })).toBe(false);
    expect(write).toHaveBeenCalledWith(GHOST_TEXT_KEY, "0");
  });
});

describe("ghost text preference", () => {
  it("round-trips through storage and announces the change", () => {
    const seen: boolean[] = [];
    const listener = (e: Event) => seen.push((e as CustomEvent<boolean>).detail);
    window.addEventListener("comnd:ghost-text", listener);

    try {
      expect(getGhostTextEnabled()).toBe(false); // absent → clean-profile default
      setGhostTextEnabled(true);
      expect(getGhostTextEnabled()).toBe(true);
      expect(readStorage(GHOST_TEXT_KEY)).toBe("1");

      setGhostTextEnabled(false);
      expect(getGhostTextEnabled()).toBe(false);
      expect(seen).toEqual([true, false]);
    } finally {
      window.removeEventListener("comnd:ghost-text", listener);
    }
  });
});
