// knowledge-base/<platform>/legacy-unverified.txt is a shrink-only allow-list
// for bundled commands that predate the provenance requirement (ADR-035).
// `cargo test` checks that every entry exists and that nothing sourced stays
// listed, but it reads the post-change tree, so a PR could add a new unsourced
// command to the list and pass. This gate closes that hole by comparing each
// list against the base revision: entries present now that were absent at the
// base are additions and fail.
//
// When the base revision has no list for a platform (a PR introducing the
// list), every entry must name a command that already exists in that platform
// at the base revision, so the PR that introduces the list cannot also hide a
// brand-new unsourced command in it.
//
// The base revision is `LEGACY_RATCHET_BASE` when set, otherwise
// `origin/$GITHUB_BASE_REF` in GitHub Actions, otherwise `origin/main`, then
// `main`. CI's frontend job checks out full history so the base is available.
//
// Usage: npm run lint:legacy-ratchet
//        (= node scripts/check-legacy-ratchet.mjs)

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { pathToFileURL } from "node:url";

export const KB_ROOT = "knowledge-base";
export const LEGACY_FILE = "legacy-unverified.txt";

/** Every platform's legacy list, as repo-relative POSIX paths. */
export function legacyPaths({ cwd = process.cwd(), root = KB_ROOT } = {}) {
  const dir = join(cwd, root);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => posix.join(root, entry.name, LEGACY_FILE))
    .filter((path) => existsSync(join(cwd, path)))
    .sort();
}

/** Command names in a legacy list, trimmed and lowercased, mapped to display form. */
export function parseLegacy(text) {
  const entries = new Map();
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const display = raw.trim();
    const key = display.toLowerCase();
    if (key && !entries.has(key)) entries.set(key, display);
  }
  return entries;
}

/** Command names in one or more bundled YAML files. */
export function parseCommandNames(yamlText) {
  const names = new Set();
  for (const match of String(yamlText ?? "").matchAll(/^\s*-\s+name:\s*(.*?)\s*$/gm)) {
    let name = match[1];
    if (name.length >= 2 && (name[0] === '"' || name[0] === "'") && name.at(-1) === name[0]) {
      name = name.slice(1, -1);
    }
    if (name) names.add(name.toLowerCase());
  }
  return names;
}

/**
 * Problems with one list compared with its base content. Entries absent at the
 * base are additions. With no base list, `allowed` (the base command names for
 * that platform) bounds the entries instead of comparing against empty.
 */
export function checkRatchet({ path, currentText, baseText, allowed = null }) {
  const base = parseLegacy(baseText);
  const allowSet = allowed ? new Set(allowed) : null;
  const problems = [];
  for (const [key, display] of parseLegacy(currentText)) {
    if (base.has(key)) continue;
    if (allowSet) {
      if (!allowSet.has(key)) {
        problems.push(
          `${path}: base revision has no ${LEGACY_FILE} and no bundled command ` +
            `"${display}" (${LEGACY_FILE} may only list commands that already existed)`,
        );
      }
      continue;
    }
    problems.push(
      `${path}: added "${display}" to ${LEGACY_FILE}; the list is shrink-only — remove ` +
        "entries when back-filling provenance, never add new ones",
    );
  }
  return problems;
}

/** Resolves the base revision to compare against, or null when none is available. */
export function resolveBase({ cwd = process.cwd(), env = process.env } = {}) {
  const candidates = [];
  if (env.LEGACY_RATCHET_BASE) candidates.push(env.LEGACY_RATCHET_BASE);
  if (env.GITHUB_BASE_REF) candidates.push(`origin/${env.GITHUB_BASE_REF}`);
  candidates.push("origin/main", "main");
  for (const ref of candidates) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
        cwd,
        stdio: "ignore",
      });
      return ref;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/** Base-revision content of a path, or null when the path did not exist there. */
export function readBaseFile({ cwd = process.cwd(), ref, path }) {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}:${path}`], { cwd, stdio: "ignore" });
  } catch {
    return null;
  }
  return execFileSync("git", ["show", `${ref}:${path}`], { cwd, encoding: "utf8" });
}

/** Lowercased command names under one platform in the base revision. */
export function baseCommandNames({ cwd = process.cwd(), ref, platform }) {
  const dir = posix.join(KB_ROOT, platform, "commands");
  let files;
  try {
    files = execFileSync("git", ["ls-tree", "-r", "--name-only", ref, "--", dir], {
      cwd,
      encoding: "utf8",
    })
      .split(/\r?\n/)
      .filter((file) => file.endsWith(".yaml"));
  } catch {
    return new Set();
  }

  const names = new Set();
  for (const file of files) {
    const text = readBaseFile({ cwd, ref, path: file });
    if (text === null) continue;
    for (const name of parseCommandNames(text)) names.add(name);
  }
  return names;
}

function main() {
  const base = resolveBase();
  if (!base) {
    console.error(
      "cannot resolve a base revision; set LEGACY_RATCHET_BASE or run `git fetch origin main`",
    );
    return 1;
  }

  const paths = legacyPaths();
  if (paths.length === 0) {
    console.error(`no ${LEGACY_FILE} files found under ${KB_ROOT}/`);
    return 1;
  }

  const problems = [];
  for (const path of paths) {
    const currentText = readFileSync(path, "utf8");
    const baseText = readBaseFile({ ref: base, path });
    if (baseText === null) {
      const platform = path.split("/")[1];
      const allowed = baseCommandNames({ ref: base, platform });
      problems.push(...checkRatchet({ path, currentText, baseText: null, allowed }));
    } else {
      problems.push(...checkRatchet({ path, currentText, baseText }));
    }
  }

  for (const problem of problems) console.error(`FAIL ${problem}`);

  if (problems.length > 0) {
    console.error(
      `\n${problems.length} legacy-unverified.txt addition(s) against ${base}. ` +
        "New commands need provenance; the legacy list may only shrink.",
    );
    return 1;
  }

  console.log(`legacy ratchet ok: ${paths.length} list(s) compared against ${base}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
