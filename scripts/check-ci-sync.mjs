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
// checklist and AGENTS.md. Conditional gates (coverage, formatting, stylesheet
// checks, smoke) are still listed: conditionality is guidance in the template,
// not a reason to omit the row.
export const GATES = [
  {
    id: "frontend-eslint",
    job: "frontend",
    ci: "npm run lint",
    template: "npm run lint",
    docs: "npm run lint",
  },
  {
    id: "frontend-css-tokens",
    job: "frontend",
    ci: "npm run lint:css",
    template: "npm run lint:css",
    docs: "npm run lint:css",
  },
  {
    id: "frontend-eol",
    job: "frontend",
    ci: "npm run lint:eol",
    template: "npm run lint:eol",
    docs: "npm run lint:eol",
  },
  {
    id: "frontend-window-capabilities",
    job: "frontend",
    ci: "npm run lint:window-capabilities",
    template: "npm run lint:window-capabilities",
    docs: "npm run lint:window-capabilities",
  },
  {
    id: "frontend-deps",
    job: "frontend",
    ci: "npm run lint:deps",
    template: "npm run lint:deps",
    docs: "npm run lint:deps",
  },
  {
    id: "ci-template-sync",
    job: "frontend",
    ci: "npm run lint:ci-sync",
    template: "npm run lint:ci-sync",
    docs: "npm run lint:ci-sync",
  },
  {
    id: "frontend-build",
    job: "frontend",
    ci: "npm run build",
    template: "npm run build",
    docs: "npm run build",
  },
  {
    id: "frontend-unit-tests",
    job: "frontend",
    ci: "npm run test",
    template: "npm run test",
    docs: "npm run test",
  },
  {
    id: "frontend-coverage",
    job: "frontend",
    ci: "npm run test:coverage",
    template: "npm run test:coverage",
    docs: "npm run test:coverage",
  },
  {
    id: "rust-fmt",
    job: "rust",
    ci: "cargo fmt --all -- --check",
    template: "cargo fmt --all -- --check",
    docs: "cargo fmt --all -- --check",
  },
  {
    id: "rust-clippy",
    job: "rust",
    ci: "cargo clippy --all-targets -- -D warnings",
    template: "cargo clippy --all-targets -- -D warnings",
    docs: "cargo clippy --all-targets -- -D warnings",
  },
  {
    id: "rust-check",
    job: "rust",
    ci: "cargo check --all-targets",
    template: "cargo check --all-targets",
    docs: "cargo check --all-targets",
  },
  {
    id: "rust-tests",
    job: "rust",
    ci: "cargo test -- --nocapture",
    template: "cargo test",
    docs: "cargo test",
  },
  {
    id: "rust-release-tests",
    job: "rust",
    ci: "cargo test --release --lib",
    template: "cargo test --release --lib",
    docs: "cargo test --release --lib",
  },
  {
    id: "rust-coverage",
    job: "rust",
    ci: "npm run test:coverage:rust",
    template: "npm run test:coverage:rust",
    docs: "npm run test:coverage:rust",
  },
  {
    id: "smoke",
    job: "smoke",
    ci: "xvfb-run -a dbus-run-session -- npm run smoke -- --jobs=3",
    template: "npm run smoke",
    docs: "npm run smoke",
  },
  {
    id: "smoke-mutation-all",
    job: "smoke",
    ci: "xvfb-run -a dbus-run-session -- npm run smoke:mutation:all -- --jobs=3 --no-build",
    template: "npm run smoke:mutation:all",
    docs: "npm run smoke:mutation:all",
  },
  {
    id: "smoke-single-mutation",
    job: null,
    ci: null,
    template:
      "npm run smoke -- --mutation=focus|name|layout|suggestion|kb-layout|terminal-sidebar-layout",
    docs:
      "npm run smoke -- --mutation=focus|name|layout|suggestion|kb-layout|terminal-sidebar-layout",
  },
  {
    id: "smoke-netbox",
    job: "smoke-netbox",
    ci: "xvfb-run -a dbus-run-session -- npm run smoke:netbox -- --jobs=3",
    template: "npm run smoke:netbox",
    docs: "npm run smoke:netbox",
  },
  {
    id: "commitlint",
    job: "commitlint",
    ci:
      "npx commitlint --from origin/${{ github.event.pull_request.base.ref }} " +
      "--to ${{ github.event.pull_request.head.sha }}",
    template: "npx commitlint --from origin/main",
    docs: "npx commitlint --from origin/<target-branch>",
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
  const docsSpans = codeSpans(agentsText);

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

    if (!docsSpans.includes(gate.docs)) {
      problems.push(`${AGENTS_FILE}: documented gates are missing gate "${gate.id}": ${gate.docs}`);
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
