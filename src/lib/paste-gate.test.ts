import { describe, expect, it } from "vitest";
import { decidePaste, framePaste } from "./paste-gate";

describe("decidePaste", () => {
  it("confirms for a carriage return", () => {
    expect(decidePaste("show run\r")).toBe("confirm");
  });

  it("confirms for a line feed", () => {
    expect(decidePaste("show run\n")).toBe("confirm");
  });

  it("confirms for CRLF", () => {
    expect(decidePaste("show run\r\nshow version\r\n")).toBe("confirm");
  });

  it("passes single-line text straight through", () => {
    expect(decidePaste("show version")).toBe("direct");
    expect(decidePaste("")).toBe("direct");
  });
});

describe("framePaste", () => {
  it("frames with bracketed-paste markers when the remote enabled the mode", () => {
    expect(framePaste("show version", true)).toBe("\x1b[200~show version\x1b[201~");
  });

  it("leaves the text unframed on hosts without the mode", () => {
    expect(framePaste("show version", false)).toBe("show version");
  });
});
