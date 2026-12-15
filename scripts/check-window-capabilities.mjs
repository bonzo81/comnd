// Windows created by the app use the Tauri window close path, which is
// permissioned: `onCloseRequested` and `.destroy()` require
// `core:window:allow-destroy` in the default capability. Removing it makes
// title-bar, OS, and taskbar closes fail silently (the 0.7.0 regression).
//
// The `.destroy()` scan is receiver-aware so unrelated UI objects
// (`dropdown.destroy()`, `ghostText.destroy()`) are not treated as windows.
//
// Usage: npm run lint:window-capabilities
//        (= node scripts/check-window-capabilities.mjs)

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SOURCE_DIRS = ["src", "src-tauri/src"];
export const CAPABILITIES_FILE = "src-tauri/capabilities/default.json";
export const REQUIRED_PERMISSION = "core:window:allow-destroy";

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|rs)$/;

// Block and line comments are replaced with spaces, preserving every newline
// so reported line numbers match the source file.
export function stripComments(text) {
  const withoutBlocks = text.replace(/\/\*[\s\S]*?\*\//g, (comment) =>
    comment.replace(/[^\n]/g, " "),
  );
  return withoutBlocks.replace(/(^|[\s;{}()])\/\/.*$/gm, (comment, prefix) =>
    prefix + " ".repeat(comment.length - prefix.length),
  );
}

// Tauri window producers whose result is directly destroyed, or assigned to a
// variable and destroyed later in the same file.
const WINDOW_CALL =
  /\b(?:(?:getCurrentWindow|getCurrentWebviewWindow)\s*\(\s*\)|WebviewWindow\.getByLabel\s*\([^)]*\)|new\s+WebviewWindow\s*\([^)]*\)|get_webview_window\s*\([^)]*\)|get_window\s*\([^)]*\))\s*$/;
const WINDOW_IDENTIFIER = /window|webview|^win$/i;

function collectWindowAliases(text) {
  const aliases = new Set();

  for (const pattern of [
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*(?:await\s+)?(?:getCurrentWindow|getCurrentWebviewWindow)\s*\(\s*\)/g,
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*(?:await\s+)?WebviewWindow\.getByLabel\s*\(/g,
    /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*new\s+WebviewWindow\s*\(/g,
    /\blet\s+(?:mut\s+)?(?:Some\s*\(\s*)?([A-Za-z_][\w]*)\s*\)?\s*(?::[^=;\n]+)?=\s*[^;\n]*\.(?:get_webview_window|get_window)\s*\(/g,
  ]) {
    for (const match of text.matchAll(pattern)) aliases.add(match[1]);
  }

  return aliases;
}

function isWindowDestroyReceiver(prefix, aliases) {
  const receiver = prefix.trimEnd();
  if (WINDOW_CALL.test(receiver)) return true;
  const identifier = /([A-Za-z_$][\w$]*)\s*$/.exec(receiver)?.[1];
  return Boolean(identifier && (aliases.has(identifier) || WINDOW_IDENTIFIER.test(identifier)));
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1;
  }
  return line;
}

/** Close-path usages in one source file, as `{ file, line, kind }`. */
export function findClosePathUsages({ path, text }) {
  const cleaned = stripComments(text);
  const aliases = collectWindowAliases(cleaned);
  const usages = [];

  for (const match of cleaned.matchAll(/\bonCloseRequested\s*\(/g)) {
    usages.push({
      file: path,
      line: lineNumberAt(cleaned, match.index),
      kind: "onCloseRequested",
    });
  }

  for (const match of cleaned.matchAll(/(?:\?\.|\.)\s*destroy\s*\(/g)) {
    if (isWindowDestroyReceiver(cleaned.slice(0, match.index), aliases)) {
      usages.push({
        file: path,
        line: lineNumberAt(cleaned, match.index),
        kind: "window destroy",
      });
    }
  }

  return usages;
}

/** Parses the capability file and checks for the required permission. */
function readPermission(capabilitiesText) {
  if (typeof capabilitiesText !== "string") {
    return {
      permissionPresent: false,
      problem: `missing ${CAPABILITIES_FILE}; cannot check ${REQUIRED_PERMISSION}`,
    };
  }

  let capabilities;
  try {
    capabilities = JSON.parse(capabilitiesText);
  } catch (error) {
    return {
      permissionPresent: false,
      problem: `${CAPABILITIES_FILE}: invalid JSON (${error.message})`,
    };
  }

  if (!Array.isArray(capabilities?.permissions)) {
    return {
      permissionPresent: false,
      problem: `${CAPABILITIES_FILE}: permissions is missing or not an array`,
    };
  }

  const permissionPresent = capabilities.permissions.some(
    (permission) =>
      permission === REQUIRED_PERMISSION ||
      (permission && typeof permission === "object" && permission.identifier === REQUIRED_PERMISSION),
  );
  return { permissionPresent, problem: null };
}

/**
 * @param {{ files: { path: string, text: string }[], capabilitiesText?: string }} input
 */
export function checkWindowCapabilities({ files, capabilitiesText }) {
  const usages = files.flatMap((file) => findClosePathUsages(file));
  const { permissionPresent, problem } = readPermission(capabilitiesText);
  const problems = problem ? [problem] : [];

  if (!problem && usages.length > 0 && !permissionPresent) {
    for (const usage of usages) {
      problems.push(
        `${usage.file}:${usage.line}: ${usage.kind} requires ${REQUIRED_PERMISSION} ` +
          `in ${CAPABILITIES_FILE}`,
      );
    }
  }

  return { problems, usages, permissionPresent };
}

/** Every source file under `dir`, with forward-slash paths. */
function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(path));
    } else if (SOURCE_FILE.test(entry.name)) {
      out.push(path.replace(/\\/g, "/"));
    }
  }
  return out;
}

/** Scans the source trees and exits non-zero when the permission is missing. */
function main() {
  const files = SOURCE_DIRS.flatMap((dir) => walk(dir))
    .sort()
    .map((path) => ({ path, text: readFileSync(path, "utf8") }));

  let capabilitiesText;
  try {
    capabilitiesText = readFileSync(CAPABILITIES_FILE, "utf8");
  } catch {
    // checkWindowCapabilities reports the missing file.
  }

  const { problems, usages } = checkWindowCapabilities({ files, capabilitiesText });
  for (const problem of problems) console.error(`FAIL ${problem}`);

  if (problems.length > 0) {
    console.error(
      `\n${problems.length} window capability problem(s). Windows using ` +
        `onCloseRequested/destroy() require ${REQUIRED_PERMISSION} in ` +
        `${CAPABILITIES_FILE}.`,
    );
    return 1;
  }

  if (usages.length === 0) {
    console.log("window capabilities ok: no close-path usage found");
  } else {
    const filesUsed = new Set(usages.map((usage) => usage.file)).size;
    console.log(
      `window capabilities ok: ${usages.length} close-path usage(s) in ` +
        `${filesUsed} file(s) covered by ${REQUIRED_PERMISSION}`,
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
