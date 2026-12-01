/**
 * GlobalSearch — the title-bar placeholder (issue #260).
 *
 * The placeholder must name both search modes and the Tab switch, while
 * staying accurate when Tab means "move the highlight" instead (result list
 * open). The input's accessible name and the segment names are unchanged.
 */
import { describe, expect, it, vi } from "vitest";
import { createHarness, host } from "../../tests/harness";
import { GlobalSearch } from "./global-search";

const IDLE_PLACEHOLDER = "Search hosts & commands (Tab to switch)";

function mountSearch() {
  const h = createHarness();
  h.ipc.mock("get_hosts", [host({ display_name: "edge-01" })]);
  h.ipc.mock("list_kb_platforms", []);
  const container = h.mount();
  new GlobalSearch(
    container,
    () => {},
    () => {},
  );
  const input = container.querySelector<HTMLInputElement>(".title-bar-search-input")!;
  return { h, container, input };
}

function segments(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>(".title-bar-search-seg")];
}

describe("GlobalSearch placeholder", () => {
  it("names hosts, commands and the Tab switch at rest", () => {
    const { container, input } = mountSearch();

    expect(input.placeholder).toBe(IDLE_PLACEHOLDER);
    expect(input.getAttribute("aria-label")).toBe("Global search");
    expect(segments(container).map((s) => s.getAttribute("aria-label"))).toEqual([
      "Search hosts",
      "Search commands",
    ]);
  });

  it("keeps the same placeholder and segment names after switching mode", () => {
    const { container, input } = mountSearch();

    segments(container)[1].click();

    expect(input.placeholder).toBe(IDLE_PLACEHOLDER);
    expect(segments(container).map((s) => s.getAttribute("aria-label"))).toEqual([
      "Search hosts",
      "Search commands",
    ]);
  });

  it("drops the Tab switch hint while results are open and restores it on Escape", async () => {
    const { input } = mountSearch();

    input.value = "edge";
    input.dispatchEvent(new Event("input"));

    await vi.waitFor(() =>
      expect(document.querySelectorAll(".title-bar-search-row").length).toBe(1),
    );
    expect(input.placeholder).toBe("Search hosts & commands");

    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    expect(input.placeholder).toBe(IDLE_PLACEHOLDER);
  });
});
