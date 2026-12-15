import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  AGENTS_FILE,
  CI_FILE,
  GATES,
  TEMPLATE_FILE,
  checkCiSync,
  parseCiRuns,
  parseTemplateChecklist,
} from "./check-ci-sync.mjs";

const LINT_GATE = {
  id: "frontend-eslint",
  job: "frontend",
  ci: "npm run lint",
  template: "npm run lint",
  docs: "npm run lint",
};

const COVERAGE_GATE = {
  id: "frontend-coverage",
  job: "frontend",
  ci: "npm run test:coverage",
  template: "npm run test:coverage",
  docs: "npm run test:coverage",
};

const GATES_FIXTURE = [LINT_GATE, COVERAGE_GATE];

const CI_FIXTURE = [
  "name: CI",
  "jobs:",
  "  frontend:",
  "    name: frontend (${{ matrix.platform }})",
  "    steps:",
  "      - uses: actions/checkout@v7",
  "      - name: install dependencies",
  "        run: npm ci",
  "      - name: eslint",
  "        run: npm run lint",
  "      # Coverage runs on one leg.",
  "      - name: unit test coverage",
  "        if: matrix.platform == 'ubuntu-22.04'",
  "        run: npm run test:coverage",
].join("\n");

const TEMPLATE_FIXTURE = [
  "## Verification",
  "",
  "- [ ] `npm run lint` — ESLint",
  "- [ ] `npm run test:coverage` — coverage floors; CI runs it on one leg",
  "",
  "## Notes for reviewers",
  "",
  "- [ ] No hand-edited version numbers",
].join("\n");

const AGENTS_FIXTURE = [
  "## Verification Requirements",
  "",
  "- Run `npm run lint`.",
  "- Run `npm run test:coverage` when coverage changes.",
].join("\n");

function check(overrides = {}) {
  return checkCiSync({
    ciText: CI_FIXTURE,
    templateText: TEMPLATE_FIXTURE,
    agentsText: AGENTS_FIXTURE,
    gates: GATES_FIXTURE,
    ...overrides,
  });
}

describe("parseCiRuns", () => {
  it("reads inline and block run commands, skipping comments", () => {
    const ciText = [
      "jobs:",
      "  example:",
      "    steps:",
      "      - name: install",
      "        run: npm ci",
      "      - run: npm run lint",
      "      - name: coverage",
      "        run: |",
      "          cargo llvm-cov --no-report",
      "          # report comments are not commands",
      "          cargo llvm-cov report",
    ].join("\n");

    expect(parseCiRuns(ciText)).toEqual([
      { job: "example", step: "install", command: "npm ci", line: 5 },
      { job: "example", step: "(unnamed step)", command: "npm run lint", line: 6 },
      {
        job: "example",
        step: "coverage",
        command: "cargo llvm-cov --no-report\ncargo llvm-cov report",
        line: 8,
      },
    ]);
  });

  it("does not treat job-level fields as step names", () => {
    const ciText = [
      "jobs:",
      "  frontend:",
      "    name: frontend (${{ matrix.platform }})",
      "    steps:",
      "      - run: npm ci",
    ].join("\n");

    expect(parseCiRuns(ciText)).toEqual([
      { job: "frontend", step: "(unnamed step)", command: "npm ci", line: 5 },
    ]);
  });
});

describe("parseTemplateChecklist", () => {
  it("returns only Verification items, folding continuations", () => {
    expect(parseTemplateChecklist(TEMPLATE_FIXTURE)).toEqual([
      "`npm run lint` — ESLint",
      "`npm run test:coverage` — coverage floors; CI runs it on one leg",
    ]);
  });
});

describe("checkCiSync", () => {
  it("passes when CI, the template and docs match the manifest", () => {
    expect(check().problems).toEqual([]);
  });

  it("handles conditional CI gates that are still listed in the template", () => {
    expect(check().problems).toEqual([]);
  });

  it("fails when a gate is removed from the PR template", () => {
    const templateText = TEMPLATE_FIXTURE.replace(
      "- [ ] `npm run test:coverage` — coverage floors; CI runs it on one leg\n",
      "",
    );

    const { problems } = check({ templateText });
    expect(problems).toEqual([
      `${TEMPLATE_FILE}: Verification checklist is missing gate "frontend-coverage": npm run test:coverage`,
    ]);
  });

  it("fails when a CI gate command changes", () => {
    const ciText = CI_FIXTURE.replace("run: npm run lint", "run: npm run lint:changed");

    const { problems } = check({ ciText });
    expect(problems).toContain(
      `${CI_FILE}: job frontend is missing gate "frontend-eslint" command: npm run lint`,
    );
    expect(problems).toContain(
      `${CI_FILE}:10: job frontend step "eslint" runs a command not in the canonical gate ` +
        "manifest or setup allowlist: npm run lint:changed",
    );
  });

  it("fails when CI adds a gate not in the manifest", () => {
    const ciText = `${CI_FIXTURE}\n      - name: new gate\n        run: npm run new-gate`;

    const { problems } = check({ ciText });
    expect(problems).toEqual([
      `${CI_FILE}:16: job frontend step "new gate" runs a command not in the canonical gate ` +
        "manifest or setup allowlist: npm run new-gate",
    ]);
  });

  it("fails when AGENTS.md omits a documented gate", () => {
    const agentsText = AGENTS_FIXTURE.replace(
      "- Run `npm run test:coverage` when coverage changes.",
      "",
    );

    const { problems } = check({ agentsText });
    expect(problems).toEqual([
      `${AGENTS_FILE}: documented gates are missing gate "frontend-coverage": npm run test:coverage`,
    ]);
  });

  it("fails when the template lists a gate not in the manifest", () => {
    const templateText = TEMPLATE_FIXTURE.replace(
      "- [ ] `npm run test:coverage`",
      "- [ ] `npm run extra-gate`\n- [ ] `npm run test:coverage`",
    );

    const { problems } = check({ templateText });
    expect(problems).toContain(
      `${TEMPLATE_FILE}: checklist command is not in the canonical gate manifest: npm run extra-gate`,
    );
  });

  it("passes on the repository files", () => {
    const root = process.cwd();
    const result = checkCiSync({
      ciText: readFileSync(join(root, CI_FILE), "utf8"),
      templateText: readFileSync(join(root, TEMPLATE_FILE), "utf8"),
      agentsText: readFileSync(join(root, AGENTS_FILE), "utf8"),
    });
    expect(result.problems).toEqual([]);
    expect(result.gates).toBe(GATES);
  });
});
