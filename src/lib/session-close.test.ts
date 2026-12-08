import { describe, expect, it } from "vitest";
import { shouldConfirmSessionClose } from "./session-close";

describe("shouldConfirmSessionClose", () => {
  it("does not confirm a dropped connection — nothing is live", () => {
    expect(shouldConfirmSessionClose("disconnected")).toBe(false);
  });

  it("does not confirm a failed attempt kept open for Retry", () => {
    expect(shouldConfirmSessionClose("error")).toBe(false);
  });

  it("confirms a connected session", () => {
    expect(shouldConfirmSessionClose("connected")).toBe(true);
  });

  it("confirms a connection still in progress", () => {
    expect(shouldConfirmSessionClose("connecting")).toBe(true);
  });
});
