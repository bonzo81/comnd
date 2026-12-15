// Dependency policy gate: keeps the frontend framework-free (no React, Vue or
// Svelte) and keeps the Rust YAML stack on the maintained `yaml_serde` crate
// instead of the unmaintained/unsound `serde_yml` or `serde_yaml`.
//
// The manifests are parsed rather than grepped so comments in Cargo.toml and
// Cargo.lock cannot cause false positives or hide a dependency.
//
// Usage: npm run lint:deps
//        (= node scripts/check-dependencies.mjs)

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const PACKAGE_JSON = "package.json";
export const CARGO_TOML = "src-tauri/Cargo.toml";
export const CARGO_LOCK = "src-tauri/Cargo.lock";

export const BANNED_UI_FRAMEWORKS = ["react", "vue", "svelte"];
export const BANNED_YAML_CRATES = ["serde_yml", "serde_yaml"];
export const REQUIRED_YAML_CRATE = "yaml_serde";

const PACKAGE_DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];

const DEPENDENCY_TABLES = new Set(["dependencies", "dev-dependencies", "build-dependencies"]);

// Replaces TOML comments with spaces while preserving strings and newlines.
export function stripTomlComments(text) {
  let out = "";
  let quote = null;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];

    if (quote === '"') {
      out += ch;
      if (ch === "\\" && i + 1 < text.length) {
        out += text[i + 1];
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
    } else if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length) out += "\n";
    } else {
      out += ch;
    }
  }

  return out;
}

function unquoteTomlKey(key) {
  if (key.length >= 2 && key.startsWith('"') && key.endsWith('"')) {
    return key.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  if (key.length >= 2 && key.startsWith("'") && key.endsWith("'")) {
    return key.slice(1, -1);
  }
  return key;
}

function splitKeyPath(pathText) {
  const segments = [];
  let current = "";
  let quote = null;

  for (let i = 0; i < pathText.length; i += 1) {
    const ch = pathText[i];
    if (quote) {
      current += ch;
      if (quote === '"' && ch === "\\" && i + 1 < pathText.length) {
        current += pathText[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ".") {
      segments.push(unquoteTomlKey(current.trim()));
      current = "";
    } else {
      current += ch;
    }
  }

  if (current.trim()) segments.push(unquoteTomlKey(current.trim()));
  return segments.filter(Boolean);
}

function parseNpmAliasTarget(spec) {
  if (typeof spec !== "string") return undefined;
  const trimmed = spec.trim();
  if (!trimmed.startsWith("npm:")) return undefined;
  const rest = trimmed.slice(4).trim();
  if (!rest) return undefined;
  const versionSeparator = rest.lastIndexOf("@");
  return versionSeparator > 0 ? rest.slice(0, versionSeparator) : rest;
}

function findTopLevelEquals(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "=") {
      return i;
    }
  }
  return -1;
}

function parseTomlString(rawValue) {
  const value = rawValue.trim();
  const quote = value[0];
  if (quote !== '"' && quote !== "'") return undefined;

  let out = "";
  for (let i = 1; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === quote) return out;
    if (quote === '"' && ch === "\\" && i + 1 < value.length) {
      const escaped = value[i + 1];
      i += 1;
      if (escaped === "n") out += "\n";
      else if (escaped === "t") out += "\t";
      else if (escaped === "r") out += "\r";
      else if (escaped === "b") out += "\b";
      else if (escaped === "f") out += "\f";
      else out += escaped;
    } else {
      out += ch;
    }
  }
  return undefined;
}

function parseInlineTablePackage(rawValue) {
  const value = rawValue.trim();
  if (!value.startsWith("{")) return undefined;

  let i = 1;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i])) i += 1;
    if (i >= value.length || value[i] === "}") break;

    const keyStart = i;
    let quote = null;
    while (i < value.length) {
      const ch = value[i];
      if (quote) {
        if (quote === '"' && ch === "\\") i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "=" || ch === "," || ch === "}") {
        break;
      }
      i += 1;
    }
    if (i >= value.length || value[i] !== "=") break;
    const keyPath = splitKeyPath(value.slice(keyStart, i).trim());
    i += 1;

    const valueStart = i;
    let depth = 0;
    quote = null;
    while (i < value.length) {
      const ch = value[i];
      if (quote) {
        if (quote === '"' && ch === "\\") i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "[" || ch === "{") {
        depth += 1;
      } else if (ch === "]" || ch === "}") {
        if (depth === 0) break;
        depth -= 1;
      } else if (ch === "," && depth === 0) {
        break;
      }
      i += 1;
    }

    const entryValue = value.slice(valueStart, i).trim();
    if (keyPath.length === 1 && keyPath[0] === "package") {
      return parseTomlString(entryValue);
    }
    if (i < value.length && value[i] === ",") i += 1;
  }
  return undefined;
}

/** Dependency entries in Cargo.toml, as `{ name, section }`. */
export function parseCargoTomlDependencies(text) {
  const dependencies = [];
  const byId = new Map();
  let section = [];

  const getOrCreate = (baseParts, key, sectionLabel) => {
    const id = `${baseParts.join(".")}\u0000${key}`;
    let entry = byId.get(id);
    if (!entry) {
      entry = { name: key, section: sectionLabel };
      byId.set(id, entry);
      dependencies.push(entry);
    }
    return entry;
  };

  for (const rawLine of stripTomlComments(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("[[") && line.endsWith("]]")) {
      section = splitKeyPath(line.slice(2, -2));
      continue;
    }
    if (line.startsWith("[") && line.endsWith("]")) {
      section = splitKeyPath(line.slice(1, -1));
      const last = section[section.length - 1];
      const parent = section[section.length - 2];
      if (DEPENDENCY_TABLES.has(parent)) {
        getOrCreate(section.slice(0, -1), last, `[${section.join(".")}]`);
      }
      continue;
    }

    const last = section[section.length - 1];
    const parent = section[section.length - 2];
    const isDependencyTable = DEPENDENCY_TABLES.has(last);
    const isDependencySubtable = DEPENDENCY_TABLES.has(parent);

    if (!isDependencyTable && !isDependencySubtable) continue;

    const equals = findTopLevelEquals(line);
    if (equals === -1) continue;
    const keyPath = splitKeyPath(line.slice(0, equals).trim());
    if (keyPath.length === 0) continue;
    const valueText = line.slice(equals + 1).trim();

    if (isDependencySubtable) {
      const entry = getOrCreate(
        section.slice(0, -1),
        last,
        `[${section.join(".")}]`,
      );
      if (keyPath.length === 1 && keyPath[0] === "package") {
        const packageName = parseTomlString(valueText);
        if (packageName) entry.name = packageName;
      }
      continue;
    }

    const entry = getOrCreate(section, keyPath[0], `[${section.join(".")}]`);
    if (keyPath.length === 1) {
      const packageName = parseInlineTablePackage(valueText);
      if (packageName) entry.name = packageName;
    } else if (keyPath.length === 2 && keyPath[1] === "package") {
      const packageName = parseTomlString(valueText);
      if (packageName) entry.name = packageName;
    }
  }

  return dependencies;
}

/** Package names from Cargo.lock's `[[package]]` blocks. */
export function parseCargoLockPackageNames(text) {
  const names = [];
  let inPackage = false;

  for (const rawLine of stripTomlComments(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[") && line.endsWith("]")) {
      inPackage = line === "[[package]]";
      continue;
    }
    if (!inPackage) continue;
    const match = /^name\s*=\s*"([^"]+)"/.exec(line);
    if (match) names.push(match[1]);
  }

  return names;
}

export function checkDependencies({ packageJsonText, cargoTomlText, cargoLockText }) {
  const problems = [];

  if (typeof packageJsonText !== "string") {
    problems.push(`missing ${PACKAGE_JSON}; cannot check dependency policy`);
  } else {
    let packageJson;
    try {
      packageJson = JSON.parse(packageJsonText);
    } catch (error) {
      problems.push(`${PACKAGE_JSON}: invalid JSON (${error.message})`);
    }

    if (packageJson) {
      for (const section of PACKAGE_DEPENDENCY_SECTIONS) {
        const entries = packageJson[section];
        if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
        for (const [name, spec] of Object.entries(entries)) {
          if (BANNED_UI_FRAMEWORKS.includes(name)) {
            problems.push(
              `${PACKAGE_JSON}: banned UI framework "${name}" in ${section}; ` +
                "the app uses vanilla TypeScript",
            );
            continue;
          }
          const aliasTarget = parseNpmAliasTarget(spec);
          const bannedAlias =
            aliasTarget &&
            BANNED_UI_FRAMEWORKS.find((framework) => framework === aliasTarget.toLowerCase());
          if (bannedAlias) {
            problems.push(
              `${PACKAGE_JSON}: banned UI framework "${bannedAlias}" (aliased as "${name}") ` +
                `in ${section}; the app uses vanilla TypeScript`,
            );
          }
        }
      }
    }
  }

  if (typeof cargoTomlText !== "string") {
    problems.push(`missing ${CARGO_TOML}; cannot check dependency policy`);
  } else {
    const dependencies = parseCargoTomlDependencies(cargoTomlText);
    for (const dependency of dependencies) {
      if (BANNED_YAML_CRATES.includes(dependency.name)) {
        problems.push(
          `${CARGO_TOML}: banned YAML crate "${dependency.name}" in ${dependency.section}; ` +
            `use "${REQUIRED_YAML_CRATE}"`,
        );
      }
    }
    if (!dependencies.some((dependency) => dependency.name === REQUIRED_YAML_CRATE)) {
      problems.push(
        `${CARGO_TOML}: required YAML crate "${REQUIRED_YAML_CRATE}" is missing from dependencies`,
      );
    }
  }

  if (typeof cargoLockText !== "string") {
    problems.push(`missing ${CARGO_LOCK}; cannot check dependency policy`);
  } else {
    const names = parseCargoLockPackageNames(cargoLockText);
    const present = new Set(names);
    for (const banned of BANNED_YAML_CRATES) {
      if (present.has(banned)) {
        problems.push(
          `${CARGO_LOCK}: banned YAML crate "${banned}" present; ` +
            `use "${REQUIRED_YAML_CRATE}"`,
        );
      }
    }
    if (!present.has(REQUIRED_YAML_CRATE)) {
      problems.push(`${CARGO_LOCK}: required YAML crate "${REQUIRED_YAML_CRATE}" is missing`);
    }
  }

  return { problems };
}

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function main() {
  const { problems } = checkDependencies({
    packageJsonText: readText(PACKAGE_JSON),
    cargoTomlText: readText(CARGO_TOML),
    cargoLockText: readText(CARGO_LOCK),
  });

  for (const problem of problems) console.error(`FAIL ${problem}`);

  if (problems.length > 0) {
    console.error(
      `\n${problems.length} dependency policy problem(s). The app must stay ` +
        "framework-free and use yaml_serde for YAML.",
    );
    return 1;
  }

  console.log(
    `dependency policy ok: no banned UI frameworks or YAML crates; ` +
      `${REQUIRED_YAML_CRATE} present in ${CARGO_TOML} and ${CARGO_LOCK}`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
