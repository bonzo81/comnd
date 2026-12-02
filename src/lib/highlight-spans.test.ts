import { describe, expect, it } from "vitest";
import type { HighlightRule } from "./highlight-rules";
import { matchLine } from "./highlight-spans";

describe("matchLine", () => {
  it("returns spans in start order with the rule colour", () => {
    const rules: HighlightRule[] = [
      { pattern: /error/gi, color: "red", priority: 10 },
      { pattern: /\d+\.\d+\.\d+\.\d+/g, color: "yellow", priority: 5 },
    ];

    expect(matchLine("10.0.0.1 error", rules)).toEqual([
      { start: 0, length: 8, color: "yellow" },
      { start: 9, length: 5, color: "red" },
    ]);
  });

  it("keeps the first rule to claim an overlapping span", () => {
    const rules: HighlightRule[] = [
      { pattern: /error/i, color: "red", priority: 1 },
      { pattern: /error here/i, color: "green", priority: 2 },
    ];

    expect(matchLine("error here", rules)).toEqual([{ start: 0, length: 5, color: "red" }]);
  });

  it("finds every match and does not leak regex state between calls", () => {
    const rules: HighlightRule[] = [{ pattern: /up/gi, color: "green", priority: 1 }];

    expect(matchLine("up up", rules)).toHaveLength(2);
    expect(matchLine("up up", rules)).toHaveLength(2);
  });
});
