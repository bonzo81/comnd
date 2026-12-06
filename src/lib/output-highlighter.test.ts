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

  it("counts lines rather than chunks", () => {
    const highlighter = new OutputHighlighter("linux-bash");

    // 251 one-line chunks are 251 lines, not the 502 a split-per-chunk count
    // produced, so they must not trip the 500-line threshold.
    let decorated = 0;
    for (let index = 0; index < 251; index++) {
      if (highlighter.shouldDecorate("10.0.0.1\r\n")) decorated++;
    }
    expect(decorated).toBe(251);
  });

  it("counts the same output the same way however it is chunked", () => {
    const oneChunk = new OutputHighlighter("linux-bash");
    const manyChunks = new OutputHighlighter("linux-bash");
    const lines = 300;

    expect(oneChunk.shouldDecorate("10.0.0.1\r\n".repeat(lines))).toBe(true);
    for (let index = 0; index < lines; index++) {
      expect(manyChunks.shouldDecorate("10.0.0.1\r\n")).toBe(true);
    }
  });

  it("counts each line when the chunks split at the newline", () => {
    const highlighter = new OutputHighlighter("linux-bash");

    // "a" opens a line; each "\na" closes it and opens the next, so every
    // chunk is one line. 501 lines in the window crosses the 500-line mark.
    expect(highlighter.shouldDecorate("a")).toBe(true);
    let decorated = 0;
    for (let index = 0; index < 500; index++) {
      if (highlighter.shouldDecorate("\na")) decorated++;
    }
    expect(decorated).toBe(499);
  });
});
