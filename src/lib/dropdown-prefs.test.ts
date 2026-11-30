import { beforeEach, describe, expect, it } from "vitest";
import { clearStorage, readStorage, writeStorage } from "./storage";
import { getDropdownPosition, setDropdownPosition } from "./dropdown-prefs";

const KEY = "comnd-dropdown-position";

describe("suggestion box position preference", () => {
  beforeEach(() => clearStorage());

  it("follows the cursor by default", () => {
    expect(getDropdownPosition()).toBe("cursor");
  });

  it("round-trips a fixed position and announces the change", () => {
    const seen: string[] = [];
    const on = (e: Event) => seen.push((e as CustomEvent<string>).detail);
    window.addEventListener("comnd:dropdown-position", on);
    try {
      setDropdownPosition("fixed");
    } finally {
      window.removeEventListener("comnd:dropdown-position", on);
    }

    expect(readStorage(KEY)).toBe("fixed");
    expect(getDropdownPosition()).toBe("fixed");
    expect(seen).toEqual(["fixed"]);
  });

  it("falls back to follow-cursor for an unreadable value", () => {
    writeStorage(KEY, "somewhere-else");
    expect(getDropdownPosition()).toBe("cursor");
  });
});
