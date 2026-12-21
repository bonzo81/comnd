// The CI workflow is the authoritative list of gates. This check keeps the
// PR template checklist and the gates documented in AGENTS.md aligned with
// it, and fails when a CI gate command changes, a gate disappears from the
// template or docs, or CI runs a new gate that is not in the manifest.
//
// ci.yml is parsed only for `jobs` -> `steps` -> `run` commands. Setup steps
// (installs, caches, coverage report generation) live in SETUP_COMMANDS, so
// adding a gate step without adding it to the manifest fails here.
//
// Usage: npm run lint:ci-sync
//        (= node scripts/check-ci-sync.mjs)

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const CI_FILE = ".github/workflows/ci.yml";
export const TEMPLATE_FILE = ".github/pull_request_template.md";
export const AGENTS_FILE = "AGENTS.md";

// Canonical gate list. `job` and `ci` describe the workflow step; `template`
// and `docs` are the command tokens that must appear in the PR template
// checklist and in the AGENTS.md entry named by `docsSection` and `docsEntry`.
// Conditional gates (coverage, formatting, stylesheet checks, smoke) are still
// listed: conditionality is guidance in the template, not a reason to omit the
// row.
export const GATES = [
  {
    id: "frontend-eslint",
    job: "frontend",
    ci: "npm run lint",
    template: "npm run lint",
    docs: "npm run lint",
    docsSection: "Verification Requirements",
    docsEntry: "Frontend linting:",
  },
  {
    id: "frontend-css-tokens",
    job: "frontend",
    ci: "npm run lint:css",
    template: "npm run lint:css",
    docs: "npm run lint:css",
    docsSection: "Code Style > CSS",
    docsEntry: "The token standard is",
  },
  {
    id: "frontend-eol",
    job: "frontend",
    ci: "npm run lint:eol",
    template: "npm run lint:eol",
    docs: "npm run lint:eol",
    docsSection: "Verification Requirements",
    docsEntry: "Formatting:",
  },
  {
    id: "frontend-window-capabilities",
    job: "frontend",
    ci: "npm run lint:window-capabilities",
    template: "npm run lint:window-capabilities",
    docs: "npm run lint:window-capabilities",
    docsSection: "Verification Requirements",
    docsEntry: "Window close capability:",
  },
  {
    id: "frontend-deps",
    job: "frontend",
    ci: "npm run lint:deps",
    template: "npm run lint:deps",
    docs: "npm run lint:deps",
    docsSection: "Verification Requirements",
    docsEntry: "Dependency policy:",
  },
  {
    id: "kb-legacy-ratchet",
    job: "frontend",
    ci: "npm run lint:legacy-ratchet",
    template: "npm run lint:legacy-ratchet",
    docs: "npm run lint:legacy-ratchet",
    docsSection: "Verification Requirements",
    docsEntry: "KB legacy ratchet:",
  },
  {
    id: "ci-template-sync",
    job: "frontend",
    ci: "npm run lint:ci-sync",
    template: "npm run lint:ci-sync",
    docs: "npm run lint:ci-sync",
    docsSection: "Verification Requirements",
    docsEntry: "CI gate sync:",
  },
  {
    id: "frontend-build",
    job: "frontend",
    ci: "npm run build",
    template: "npm run build",
    docs: "npm run build",
    docsSection: "Verification Requirements",
    docsEntry: "Frontend changes:",
  },
  {
    id: "frontend-unit-tests",
    job: "frontend",
    ci: "npm run test",
    template: "npm run test",
    docs: "npm run test",
    docsSection: "Verification Requirements",
    docsEntry: "Frontend logic with test files:",
  },
  {
    id: "frontend-coverage",
    job: "frontend",
    ci: "npm run test:coverage",
    template: "npm run test:coverage",
    docs: "npm run test:coverage",
    docsSection: "Verification Requirements",
    docsEntry: "Coverage is a report",
  },
  {
    id: "rust-fmt",
    job: "rust",
    ci: "cargo fmt --all -- --check",
    template: "cargo fmt --all -- --check",
    docs: "cargo fmt --all -- --check",
    docsSection: "Verification Requirements",
    docsEntry: "Rust formatting:",
  },
  {
    id: "rust-clippy",
    job: "rust",
    ci: "cargo clippy --all-targets -- -D warnings",
    template: "cargo clippy --all-targets -- -D warnings",
    docs: "cargo clippy --all-targets -- -D warnings",
    docsSection: "Verification Requirements",
    docsEntry: "Rust lints:",
  },
  {
    id: "rust-check",
    job: "rust",
    ci: "cargo check --all-targets",
    template: "cargo check --all-targets",
    docs: "cargo check --all-targets",
    docsSection: "Verification Requirements",
    docsEntry: "Rust changes:",
  },
  {
    id: "rust-tests",
    job: "rust",
    ci: "cargo test -- --nocapture",
    template: "cargo test",
    docs: "cargo test",
    docsSection: "Verification Requirements",
    docsEntry: "Rust tests:",
  },
  {
    id: "rust-release-tests",
    job: "rust",
    ci: "cargo test --release --lib",
    template: "cargo test --release --lib",
    docs: "cargo test --release --lib",
    docsSection: "Verification Requirements",
    docsEntry: "`cfg(test)` and `cfg(debug_assertions)` are independent:",
  },
  {
    id: "rust-coverage",
    job: "rust",
    ci: "npm run test:coverage:rust",
    template: "npm run test:coverage:rust",
    docs: "npm run test:coverage:rust",
    docsSection: "Verification Requirements",
    docsEntry: "Coverage is a report",
  },
  {
    id: "smoke",
    job: "smoke",
    ci: "xvfb-run -a dbus-run-session -- npm run smoke -- --jobs=3",
    template: "npm run smoke",
    docs: "npm run smoke",
    docsSection: "Verification Requirements",
    docsEntry: "Smoke tests:",
  },
  {
    id: "smoke-mutation-all",
    job: "smoke",
    ci: "xvfb-run -a dbus-run-session -- npm run smoke:mutation:all -- --jobs=3 --no-build",
    template: "npm run smoke:mutation:all",
    docs: "npm run smoke:mutation:all",
    docsSection: "Verification Requirements",
    docsEntry: "Smoke tests:",
  },
  {
    id: "smoke-single-mutation",
    job: null,
    ci: null,
    template:
      "npm run smoke -- --mutation=focus|name|layout|suggestion|kb-layout|terminal-sidebar-layout",
    docs:
      "npm run smoke -- --mutation=focus|name|layout|suggestion|kb-layout|terminal-sidebar-layout",
    docsSection: "Verification Requirements",
    docsEntry: "Smoke tests:",
  },
  {
    id: "smoke-netbox",
    job: "smoke-netbox",
    ci: "xvfb-run -a dbus-run-session -- npm run smoke:netbox -- --jobs=3",
    template: "npm run smoke:netbox",
    docs: "npm run smoke:netbox",
    docsSection: "Verification Requirements",
    docsEntry: "NetBox smoke tests:",
  },
  {
    id: "commitlint",
    job: "commitlint",
    ci:
      "npx commitlint --from origin/${{ github.event.pull_request.base.ref }} " +
      "--to ${{ github.event.pull_request.head.sha }}",
    template: "npx commitlint --from origin/main",
    docs: "npx commitlint --from origin/<target-branch>",
    docsSection: "Git Hygiene > Before opening a PR",
    docsEntry: "Run commitlint locally on your new commits",
  },
];

// Non-gate `run:` steps in ci.yml: dependency/toolchain installs, cache
// warm-up, and coverage report generation. A command outside both this list
// and GATES is treated as a new gate until someone records it in the manifest.
export const SETUP_COMMANDS = [
  "npm ci",
  "rustup toolchain install",
  "rustup component add llvm-tools-preview",
  "cargo install cargo-llvm-cov --version 0.9.4 --locked --force",
  "cargo install tauri-driver --version 2.1.0 --locked --force",
  "git fetch origin ${{ github.event.pull_request.base.ref }}",
  "sudo apt-get update\n" +
    "sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf",
  "sudo apt-get update\n" +
    "sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf " +
    "webkit2gtk-driver xvfb dbus",
  "cargo llvm-cov --no-report\n" +
    "cargo llvm-cov report\n" +
    "cargo llvm-cov report --html --output-dir target/coverage-html\n" +
    "cargo llvm-cov report --lcov --output-path target/coverage.lcov\n" +
    "cargo llvm-cov report --json --summary-only --output-path target/coverage.json",
];

const GATE_COMMAND = /^(?:npm run|npm |cargo |npx |node )/;

/** Normalizes one `run:` command so YAML block scalars compare consistently. */
export function normalizeCommand(command) {
  return command
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => line.replace(/\s+/g, " "))
    .join("\n");
}

function stripYamlQuotes(value) {
  const trimmed = value.trim();
  const quoted = /^(["'])(.*)\1$/.exec(trimmed);
  return quoted ? quoted[2] : trimmed;
}

function readRunValue(lines, startIndex, ownerIndent, inlineValue) {
  const value = inlineValue.trim();
  const startLine = startIndex + 1;
  if (!/^[|>][+-]?$/.test(value)) {
    return { value, lastIndex: startIndex, line: startLine };
  }

  const block = [];
  let nextIndex = startIndex + 1;
  while (nextIndex < lines.length) {
    const next = lines[nextIndex];
    if (next.trim() === "") {
      block.push("");
      nextIndex += 1;
      continue;
    }
    const indent = /^(\s*)/.exec(next)[1].length;
    if (indent <= ownerIndent) break;
    block.push(next);
    nextIndex += 1;
  }
  return { value: block.join("\n"), lastIndex: nextIndex - 1, line: startLine };
}

/**
 * Extracts `jobs` -> `steps` -> `run` commands from ci.yml. The parser is
 * deliberately limited to the workflow shape this repo uses; comments and
 * multiline `run: |` blocks are handled.
 */
export function parseCiRuns(ciText) {
  const lines = ciText.split(/\r?\n/);
  const runs = [];
  let inJobs = false;
  let currentJob = null;
  let currentStep = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].replace(/\s+$/, "");
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      currentJob = null;
      currentStep = null;
      continue;
    }
    if (/^\S/.test(line)) {
      inJobs = false;
      currentJob = null;
      currentStep = null;
      continue;
    }
    if (!inJobs) continue;

    const jobMatch = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (jobMatch) {
      currentJob = jobMatch[1];
      currentStep = null;
      continue;
    }
    if (!currentJob) continue;

    const stepMatch = /^(\s*)-\s+(.*)$/.exec(line);
    if (stepMatch) {
      const rest = stepMatch[2];
      currentStep = null;
      const inlineRun = /^run:\s*(.*)$/.exec(rest);
      if (inlineRun) {
        const result = readRunValue(lines, index, stepMatch[1].length, inlineRun[1]);
        index = result.lastIndex;
        runs.push({
          job: currentJob,
          step: "(unnamed step)",
          command: normalizeCommand(result.value),
          line: result.line,
        });
        continue;
      }
      const stepName = /^name:\s*(.*)$/.exec(rest);
      currentStep = stepName ? stripYamlQuotes(stepName[1]) : rest.split(":")[0].trim();
      continue;
    }

    const propertyName = /^(\s{6,})name:\s*(.*)$/.exec(line);
    if (propertyName) {
      currentStep = stripYamlQuotes(propertyName[2]);
      continue;
    }

    const runMatch = /^(\s{6,})run:\s*(.*)$/.exec(line);
    if (!runMatch) continue;

    const result = readRunValue(lines, index, runMatch[1].length, runMatch[2]);
    index = result.lastIndex;
    runs.push({
      job: currentJob,
      step: currentStep ?? "(unnamed step)",
      command: normalizeCommand(result.value),
      line: result.line,
    });
  }
  return runs;
}

/** Inline backtick code spans, e.g. commands in the template and AGENTS.md. */
export function codeSpans(text) {
  return [...text.matchAll(/`([^`\n]+)`/g)].map((match) => match[1].trim());
}

/** Checklist item text from the template's Verification section. */
export function parseTemplateChecklist(templateText) {
  const items = [];
  let inVerification = false;

  for (const rawLine of templateText.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, "");
    if (/^##\s+/.test(line)) {
      inVerification = /^##\s+Verification\b/.test(line);
      continue;
    }
    if (!inVerification) continue;

    const itemMatch = /^- \[[ xX]\]\s+(.*)$/.exec(line);
    if (itemMatch) {
      items.push(itemMatch[1].trim());
      continue;
    }
    if (/^\s+\S/.test(line) && items.length > 0) {
      items[items.length - 1] += ` ${line.trim()}`;
    }
  }
  return items;
}

/**
 * Markdown sections in AGENTS.md keyed by heading path, excluding the document
 * H1. Content includes nested subsections until the next heading of the same
 * or higher level.
 */
export function parseAgentsSections(text) {
  const lines = text.split(/\r?\n/);
  const headings = [];
  const stack = [];
  let inFence = false;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;

    const level = match[1].length;
    const title = match[2].trim();
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, title });
    const path = stack
      .filter((heading) => heading.level > 1)
      .map((heading) => heading.title)
      .join(" > ");
    headings.push({ level, line: index, path: path || title });
  }

  const sections = new Map();
  for (let index = 0; index < headings.length; index++) {
    const heading = headings[index];
    let end = lines.length;
    for (let next = index + 1; next < headings.length; next++) {
      if (headings[next].level <= heading.level) {
        end = headings[next].line;
        break;
      }
    }
    const content = lines.slice(heading.line + 1, end).join("\n");
    sections.set(heading.path, (sections.get(heading.path) ?? "") + content);
  }
  return sections;
}

/**
 * Bullet (including nested continuation lines) and paragraph entries within a
 * Markdown section.
 */
export function parseAgentsEntries(sectionText) {
  const entries = [];
  const current = [];
  let currentKind = null;
  let inFence = false;

  const flush = () => {
    if (current.length > 0) {
      entries.push(current.join("\n").trim());
      current.length = 0;
    }
    currentKind = null;
  };

  for (const rawLine of sectionText.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, "");
    if (/^\s*(```|~~~)/.test(line)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.trim() === "") {
      flush();
      continue;
    }

    const bullet = /^- (.*)$/.exec(line);
    if (bullet) {
      flush();
      current.push(bullet[1].trim());
      currentKind = "bullet";
      continue;
    }
    if (currentKind === "bullet") {
      current.push(line.trim());
      continue;
    }
    if (currentKind === "paragraph") {
      current.push(line.trim());
      continue;
    }
    current.push(line.trim());
    currentKind = "paragraph";
  }
  flush();
  return entries;
}

function firstLine(command) {
  return command.split("\n")[0];
}

/**
 * @param {{ ciText: string, templateText: string, agentsText: string, gates?: typeof GATES }} input
 */
export function checkCiSync({ ciText, templateText, agentsText, gates = GATES }) {
  const problems = [];
  const ciRuns = parseCiRuns(ciText);
  const checklist = parseTemplateChecklist(templateText);
  const docsSections = parseAgentsSections(agentsText);

  const gateCommands = new Set(gates.filter((gate) => gate.ci).map((gate) => normalizeCommand(gate.ci)));
  const setupCommands = new Set(SETUP_COMMANDS.map(normalizeCommand));
  const runsByJob = new Map();

  for (const run of ciRuns) {
    const command = normalizeCommand(run.command);
    if (!runsByJob.has(run.job)) runsByJob.set(run.job, []);
    runsByJob.get(run.job).push(command);
    if (!gateCommands.has(command) && !setupCommands.has(command)) {
      problems.push(
        `${CI_FILE}:${run.line}: job ${run.job} step "${run.step}" runs a command not ` +
          `in the canonical gate manifest or setup allowlist: ${firstLine(command)}`,
      );
    }
  }

  for (const gate of gates) {
    if (gate.ci) {
      const jobCommands = runsByJob.get(gate.job) ?? [];
      if (!jobCommands.includes(normalizeCommand(gate.ci))) {
        problems.push(
          `${CI_FILE}: job ${gate.job} is missing gate "${gate.id}" command: ${gate.ci}`,
        );
      }
    }

    if (!checklist.some((item) => codeSpans(item).includes(gate.template))) {
      problems.push(
        `${TEMPLATE_FILE}: Verification checklist is missing gate "${gate.id}": ${gate.template}`,
      );
    }

    if (!gate.docsSection || !gate.docsEntry) {
      problems.push(
        `${AGENTS_FILE}: gate "${gate.id}" must declare docsSection and docsEntry: ${gate.docs}`,
      );
    } else {
      const sectionText = docsSections.get(gate.docsSection);
      if (sectionText === undefined) {
        problems.push(
          `${AGENTS_FILE}: section "${gate.docsSection}" is missing the gate "${gate.id}" ` +
            `entry "${gate.docsEntry}": ${gate.docs}`,
        );
      } else {
        const entries = parseAgentsEntries(sectionText);
        const found = entries.some(
          (entry) => entry.startsWith(gate.docsEntry) && codeSpans(entry).includes(gate.docs),
        );
        if (!found) {
          problems.push(
            `${AGENTS_FILE}: section "${gate.docsSection}" entry "${gate.docsEntry}" is missing ` +
              `the gate "${gate.id}" command: ${gate.docs}`,
          );
        }
      }
    }
  }

  const manifestTemplateCommands = new Set(gates.map((gate) => gate.template));
  for (const item of checklist) {
    const gateSpan = codeSpans(item).find((span) => GATE_COMMAND.test(span));
    if (gateSpan && !manifestTemplateCommands.has(gateSpan)) {
      problems.push(
        `${TEMPLATE_FILE}: checklist command is not in the canonical gate manifest: ${gateSpan}`,
      );
    }
  }

  return { problems, ciRuns, checklist, gates };
}

function main() {
  let ciText;
  let templateText;
  let agentsText;
  try {
    ciText = readFileSync(CI_FILE, "utf8");
    templateText = readFileSync(TEMPLATE_FILE, "utf8");
    agentsText = readFileSync(AGENTS_FILE, "utf8");
  } catch (error) {
    console.error(`cannot read CI sync inputs: ${error.message}`);
    return 1;
  }

  const { problems, gates } = checkCiSync({ ciText, templateText, agentsText });
  for (const problem of problems) console.error(`FAIL ${problem}`);

  if (problems.length > 0) {
    console.error(
      `\n${problems.length} CI gate sync problem(s). Keep ${CI_FILE}, ` +
        `${TEMPLATE_FILE} and the documented gates in ${AGENTS_FILE} aligned.`,
    );
    return 1;
  }

  const ciGateCount = gates.filter((gate) => gate.ci).length;
  console.log(
    `ci gate sync ok: ${ciGateCount} CI gate(s) match ${TEMPLATE_FILE} and ${AGENTS_FILE}`,
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
