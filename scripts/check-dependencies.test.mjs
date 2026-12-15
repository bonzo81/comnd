import { describe, expect, it } from "vitest";

import {
  CARGO_LOCK,
  CARGO_TOML,
  PACKAGE_JSON,
  checkDependencies,
  parseCargoLockPackageNames,
  parseCargoTomlDependencies,
  stripTomlComments,
} from "./check-dependencies.mjs";

const PACKAGE_JSON_OK = JSON.stringify({
  dependencies: { "@xterm/xterm": "^6.0.0" },
  devDependencies: { vitest: "^5.1.2" },
});

const CARGO_TOML_OK = [
  "[package]",
  'name = "comnd"',
  "",
  "[dependencies]",
  'serde = "1"',
  'yaml_serde = "0.10"',
].join("\n");

const CARGO_LOCK_OK = [
  "version = 4",
  "",
  "[[package]]",
  'name = "comnd"',
  'version = "0.10.0"',
  "",
  "[[package]]",
  'name = "yaml_serde"',
  'version = "0.10.0"',
].join("\n");

function check(overrides = {}) {
  return checkDependencies({
    packageJsonText: PACKAGE_JSON_OK,
    cargoTomlText: CARGO_TOML_OK,
    cargoLockText: CARGO_LOCK_OK,
    ...overrides,
  });
}

describe("stripTomlComments", () => {
  it("removes comments but keeps # inside quoted strings", () => {
    expect(stripTomlComments('key = "a#b" # trailing\nnext = 1\n')).toBe(
      'key = "a#b" \nnext = 1\n',
    );
  });
});

describe("parseCargoTomlDependencies", () => {
  it("reads dependency tables, subtables and target tables", () => {
    const toml = [
      "[dependencies]",
      'serde = "1"',
      "",
      "[dev-dependencies]",
      'tokio = "1"',
      "",
      '[target.\'cfg(unix)\'.dependencies]',
      'libc = "0.2"',
      "",
      "[dependencies.quoted]",
      'version = "1"',
    ].join("\n");

    expect(parseCargoTomlDependencies(toml)).toEqual([
      { name: "serde", section: "[dependencies]" },
      { name: "tokio", section: "[dev-dependencies]" },
      { name: "libc", section: "[target.cfg(unix).dependencies]" },
      { name: "quoted", section: "[dependencies.quoted]" },
    ]);
  });

  it("resolves dotted keys and package aliases to effective crate names", () => {
    const toml = [
      "[dependencies]",
      'yaml_serde.version = "0.10"',
      'yaml = { version = "0.10", features = ["a", "b"], package = "yaml_serde" }',
      'renamed = { package = "serde_yaml", version = "0.9" }',
      'serde.package = "serde_json"',
      "",
      "[dependencies.alias]",
      'package = "yaml_serde"',
      'version = "0.10"',
    ].join("\n");

    expect(parseCargoTomlDependencies(toml)).toEqual([
      { name: "yaml_serde", section: "[dependencies]" },
      { name: "yaml_serde", section: "[dependencies]" },
      { name: "serde_yaml", section: "[dependencies]" },
      { name: "serde_json", section: "[dependencies]" },
      { name: "yaml_serde", section: "[dependencies.alias]" },
    ]);
  });
});

describe("parseCargoLockPackageNames", () => {
  it("reads package names from [[package]] blocks only", () => {
    const lock = [
      "# name = \"commented-out\"",
      "version = 4",
      "",
      "[[package]]",
      'name = "alpha"',
      'version = "1.0.0"',
      "",
      "[[package]]",
      'name = "beta"',
      'version = "2.0.0"',
    ].join("\n");

    expect(parseCargoLockPackageNames(lock)).toEqual(["alpha", "beta"]);
  });
});

describe("checkDependencies", () => {
  it("passes a clean tree", () => {
    expect(check().problems).toEqual([]);
  });

  it("fails when serde_yaml is a Cargo.toml dependency", () => {
    const result = check({
      cargoTomlText: CARGO_TOML_OK.replace(
        'serde = "1"',
        'serde = "1"\nserde_yaml = "0.9"',
      ),
    });

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain(CARGO_TOML);
    expect(result.problems[0]).toContain("serde_yaml");
  });

  it("fails when serde_yml is a Cargo.toml dependency", () => {
    const result = check({
      cargoTomlText: `${CARGO_TOML_OK}\nserde_yml = "0.0.12"\n`,
    });

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("serde_yml");
  });

  it("accepts yaml_serde declared with a dotted key", () => {
    const result = check({
      cargoTomlText: ['[dependencies]', 'serde = "1"', 'yaml_serde.version = "0.10"'].join("\n"),
    });

    expect(result.problems).toEqual([]);
  });

  it("fails when serde_yaml is declared with a dotted key", () => {
    const result = check({
      cargoTomlText: [
        "[dependencies]",
        'serde_yaml.version = "0.9"',
        'yaml_serde = "0.10"',
      ].join("\n"),
    });

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("serde_yaml");
  });

  it("accepts yaml_serde renamed with the Cargo package field", () => {
    const result = check({
      cargoTomlText: [
        "[dependencies]",
        'serde = "1"',
        'yaml = { package = "yaml_serde", version = "0.10" }',
      ].join("\n"),
    });

    expect(result.problems).toEqual([]);
  });

  it("accepts a renamed Cargo dependency subtable", () => {
    const result = check({
      cargoTomlText: [
        "[dependencies]",
        'serde = "1"',
        "",
        "[dependencies.yaml]",
        'package = "yaml_serde"',
        'version = "0.10"',
      ].join("\n"),
    });

    expect(result.problems).toEqual([]);
  });

  it("fails when serde_yaml is aliased with the Cargo package field", () => {
    const result = check({
      cargoTomlText: `${CARGO_TOML_OK}\nyaml = { package = "serde_yaml", version = "0.9" }\n`,
    });

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("serde_yaml");
  });

  it("fails when serde_yml or serde_yaml is in Cargo.lock", () => {
    const result = check({
      cargoLockText: `${CARGO_LOCK_OK}\n\n[[package]]\nname = "serde_yaml"\n`,
    });

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain(CARGO_LOCK);
    expect(result.problems[0]).toContain("serde_yaml");
  });

  it("fails when yaml_serde is missing from Cargo.toml", () => {
    const result = check({
      cargoTomlText: ['[dependencies]', 'serde = "1"'].join("\n"),
    });

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("yaml_serde");
    expect(result.problems[0]).toContain("missing");
  });

  it("fails when yaml_serde is missing from Cargo.lock", () => {
    const result = check({
      cargoLockText: 'version = 4\n\n[[package]]\nname = "comnd"\n',
    });

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain(CARGO_LOCK);
    expect(result.problems[0]).toContain("yaml_serde");
  });

  it("fails when a banned UI framework is in dependencies", () => {
    const result = check({
      packageJsonText: JSON.stringify({
        dependencies: { react: "^19.0.0" },
        devDependencies: { vitest: "^5.1.2" },
      }),
    });

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain(PACKAGE_JSON);
    expect(result.problems[0]).toContain("react");
    expect(result.problems[0]).toContain("dependencies");
  });

  it("fails when banned UI frameworks are in devDependencies", () => {
    const result = check({
      packageJsonText: JSON.stringify({
        dependencies: { "@xterm/xterm": "^6.0.0" },
        devDependencies: { vue: "^3.0.0", svelte: "^5.0.0" },
      }),
    });

    expect(result.problems).toHaveLength(2);
    expect(result.problems[0]).toContain("vue");
    expect(result.problems[0]).toContain("devDependencies");
    expect(result.problems[1]).toContain("svelte");
    expect(result.problems[1]).toContain("devDependencies");
  });

  it("fails when a banned UI framework is installed through an npm alias", () => {
    const result = check({
      packageJsonText: JSON.stringify({
        dependencies: { ui: "npm:react@^19.0.0" },
        devDependencies: { vitest: "^5.1.2" },
      }),
    });

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain(PACKAGE_JSON);
    expect(result.problems[0]).toContain("react");
    expect(result.problems[0]).toContain("ui");
    expect(result.problems[0]).toContain("dependencies");
  });

  it("fails when banned UI frameworks are aliased in devDependencies", () => {
    const result = check({
      packageJsonText: JSON.stringify({
        dependencies: { "@xterm/xterm": "^6.0.0" },
        devDependencies: {
          "ui-vue": "npm:vue@^3.0.0",
          "ui-svelte": "npm:svelte@^5.0.0",
        },
      }),
    });

    expect(result.problems).toHaveLength(2);
    expect(result.problems[0]).toContain("vue");
    expect(result.problems[0]).toContain("devDependencies");
    expect(result.problems[1]).toContain("svelte");
    expect(result.problems[1]).toContain("devDependencies");
  });

  it("ignores npm aliases that target other packages", () => {
    const result = check({
      packageJsonText: JSON.stringify({
        dependencies: { xterm: "npm:@xterm/xterm@^6.0.0" },
        devDependencies: { vitest: "^5.1.2" },
      }),
    });

    expect(result.problems).toEqual([]);
  });

  it("does not treat comments in Cargo.toml as dependencies", () => {
    const result = check({
      cargoTomlText: [
        "[dependencies]",
        "# serde_yaml = \"0.9\"",
        "# serde_yml = \"0.0.12\"",
        "# yaml_serde = \"0.10\"",
        'serde = "1"',
        'yaml_serde = "0.10"',
      ].join("\n"),
    });

    expect(result.problems).toEqual([]);
  });

  it("does not count a commented-out yaml_serde as present", () => {
    const result = check({
      cargoTomlText: [
        "[dependencies]",
        'serde = "1"',
        '# yaml_serde = "0.10"',
      ].join("\n"),
    });

    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("yaml_serde");
  });

  it("ignores a commented-out serde_yaml in Cargo.lock", () => {
    const result = check({
      cargoLockText: `# name = "serde_yaml"\n${CARGO_LOCK_OK}`,
    });

    expect(result.problems).toEqual([]);
  });
});
