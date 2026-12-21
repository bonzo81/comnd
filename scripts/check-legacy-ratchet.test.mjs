import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  baseCommandNames,
  checkRatchet,
  legacyPaths,
  parseCommandNames,
  parseLegacy,
  readBaseFile,
  resolveBase,
} from "./check-legacy-ratchet.mjs";

const PATH = "knowledge-base/test-plat/legacy-unverified.txt";

describe("parseLegacy", () => {
  it("normalizes entries and ignores blanks", () => {
    const entries = parseLegacy("\n  Show Version  \nshow ip route\n");
    expect([...entries.keys()]).toEqual(["show version", "show ip route"]);
  });
});

describe("parseCommandNames", () => {
  it("reads quoted and unquoted command names", () => {
    const names = parseCommandNames(
      'commands:\n  - name: show version\n  - name: "show ip route"\n    syntax: x\n',
    );
    expect([...names]).toEqual(["show version", "show ip route"]);
  });
});

describe("checkRatchet", () => {
  it("allows an unchanged list", () => {
    expect(
      checkRatchet({ path: PATH, currentText: "show version\n", baseText: "show version\n" }),
    ).toEqual([]);
  });

  it("allows removing entries", () => {
    expect(
      checkRatchet({
        path: PATH,
        currentText: "show version\n",
        baseText: "show version\nshow ip route\n",
      }),
    ).toEqual([]);
  });

  it("reports a newly added entry", () => {
    const problems = checkRatchet({
      path: PATH,
      currentText: "show version\nshow ntp status\n",
      baseText: "show version\n",
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('added "show ntp status"');
    expect(problems[0]).toContain("shrink-only");
  });

  it("treats a missing base list as empty", () => {
    const problems = checkRatchet({ path: PATH, currentText: "show version\n", baseText: null });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('added "show version"');
  });

  it("allows a new list only for commands already in the base revision", () => {
    const allowed = new Set(["show version"]);
    expect(
      checkRatchet({ path: PATH, currentText: "show version\n", baseText: null, allowed }),
    ).toEqual([]);

    const problems = checkRatchet({
      path: PATH,
      currentText: "show version\nshow new thing\n",
      baseText: null,
      allowed,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('no bundled command "show new thing"');
  });

  it("compares names case-insensitively", () => {
    expect(
      checkRatchet({ path: PATH, currentText: "SHOW VERSION\n", baseText: "show version\n" }),
    ).toEqual([]);
  });
});

describe("git integration", () => {
  it("finds legacy lists and reads the base revision's content", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-ratchet-"));
    try {
      const git = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
      git(["init", "--quiet", "--initial-branch=main"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      mkdirSync(join(dir, "knowledge-base/test-plat/commands"), { recursive: true });
      writeFileSync(
        join(dir, "knowledge-base/test-plat/commands/a.yaml"),
        "commands:\n  - name: show version\n  - name: show ntp status\n",
      );
      git(["add", "."]);
      git(["commit", "--quiet", "-m", "base"]);
      const baseCommit = git(["rev-parse", "HEAD"]);

      writeFileSync(join(dir, PATH), "show version\nshow ntp status\n");
      git(["add", "."]);
      git(["commit", "--quiet", "-m", "introduce list"]);

      expect(legacyPaths({ cwd: dir })).toEqual([PATH]);
      expect(resolveBase({ cwd: dir, env: {} })).toBe("main");
      expect(readBaseFile({ cwd: dir, ref: baseCommit, path: PATH })).toBeNull();
      expect(readBaseFile({ cwd: dir, ref: "main", path: PATH })).toBe(
        "show version\nshow ntp status\n",
      );
      expect(readBaseFile({ cwd: dir, ref: "main", path: "knowledge-base/missing.txt" })).toBeNull();
      expect(
        [...baseCommandNames({ cwd: dir, ref: baseCommit, platform: "test-plat" })].sort(),
      ).toEqual(["show ntp status", "show version"]);
      expect(baseCommandNames({ cwd: dir, ref: baseCommit, platform: "missing" }).size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
