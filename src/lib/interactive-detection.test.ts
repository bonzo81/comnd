import { describe, expect, it } from "vitest";
import { isLivePagerFooter, isPagerFooter } from "./interactive-detection";

describe("isPagerFooter", () => {
  it("recognises the Cisco IOS-XE / NX-OS / F5 tmsh footer", () => {
    expect(isPagerFooter("--More--")).toBe(true);
    expect(isPagerFooter("--MORE--")).toBe(true);
    expect(isPagerFooter("  -- More --  ")).toBe(true);
    expect(isPagerFooter("--More--(12%)")).toBe(true);
  });

  it("recognises the Junos footer", () => {
    expect(isPagerFooter("---(more)---")).toBe(true);
    expect(isPagerFooter("---(more 53%)---")).toBe(true);
    expect(isPagerFooter("---(MORE 100%)---")).toBe(true);
  });

  it("recognises the less / more end prompt and less colon prompt", () => {
    expect(isPagerFooter("(END)")).toBe(true);
    expect(isPagerFooter("(end)")).toBe(true);
    expect(isPagerFooter(":")).toBe(true);
  });

  it("does not arm on ordinary output, prompts, or partial footers", () => {
    expect(isPagerFooter("")).toBe(false);
    expect(isPagerFooter("   ")).toBe(false);
    expect(isPagerFooter("--More")).toBe(false);
    expect(isPagerFooter("more output")).toBe(false);
    expect(isPagerFooter("Router#")).toBe(false);
    expect(isPagerFooter("user@host:~$")).toBe(false);
    expect(isPagerFooter(": not a prompt")).toBe(false);
    expect(isPagerFooter("(END) of file")).toBe(false);
  });

  it("only treats a footer as live when the cursor is on it or its row is blank", () => {
    // The pager owns the cursor, or leaves it on the blank row below.
    expect(isLivePagerFooter("--More--", null)).toBe(true);
    expect(isLivePagerFooter("", "--More--")).toBe(true);
    expect(isLivePagerFooter("   ", "---(more)---")).toBe(true);

    // A footer above a non-blank cursor line is stale: the prompt returned, or
    // the next page has printed below it.
    expect(isLivePagerFooter("user@host:~$", "--More--")).toBe(false);
    expect(isLivePagerFooter("PAGE 2", "--More--")).toBe(false);
    expect(isLivePagerFooter("", "PAGE 2")).toBe(false);
    expect(isLivePagerFooter("", null)).toBe(false);
  });
});
