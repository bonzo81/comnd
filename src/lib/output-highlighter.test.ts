import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OutputHighlighter } from "./output-highlighter";

describe("OutputHighlighter.shouldDecorate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("decorates ordinary output", () => {
    expect(new OutputHighlighter("linux-bash").shouldDecorate("10.0.0.1\n")).toBe(true);
  });

  it("turns off for a large dump and recovers after the cooldown", () => {
    const highlighter = new OutputHighlighter("linux-bash");
    const dump = "line\n".repeat(600);

    expect(highlighter.shouldDecorate(dump)).toBe(false);

    vi.advanceTimersByTime(400);
    expect(highlighter.shouldDecorate("x")).toBe(false);

    vi.advanceTimersByTime(700);
    expect(highlighter.shouldDecorate("x")).toBe(true);
  });

  it("never decorates a platform with no rules", () => {
    expect(new OutputHighlighter("unknown-platform").shouldDecorate("10.0.0.1")).toBe(false);
  });

  it("keeps counting after a new window starts", () => {
    const highlighter = new OutputHighlighter("linux-bash");

    // 300 lines in each window stays below the 500-line threshold.
    expect(highlighter.shouldDecorate("x\n".repeat(299))).toBe(true);
    vi.advanceTimersByTime(1001);
    expect(highlighter.shouldDecorate("x\n".repeat(299))).toBe(true);
  });
});
