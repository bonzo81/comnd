import { describe, expect, it } from "vitest";

import {
  CAPABILITIES_FILE,
  REQUIRED_PERMISSION,
  checkWindowCapabilities,
  findClosePathUsages,
} from "./check-window-capabilities.mjs";

const VALID_CAPABILITIES = JSON.stringify({ permissions: [REQUIRED_PERMISSION] });

function check(files, capabilitiesText = VALID_CAPABILITIES) {
  return checkWindowCapabilities({ files, capabilitiesText });
}

function capabilities(permissions) {
  return JSON.stringify({ permissions });
}

describe("findClosePathUsages", () => {
  it("finds the main window close path", () => {
    const file = {
      path: "src/main.ts",
      text: [
        "void getCurrentWindow().onCloseRequested(onCloseRequested);",
        "void closingFlush.then(() => getCurrentWindow().destroy());",
      ].join("\n"),
    };
    expect(findClosePathUsages(file)).toEqual([
      { file: "src/main.ts", line: 1, kind: "onCloseRequested" },
      { file: "src/main.ts", line: 2, kind: "window destroy" },
    ]);
  });

  it("finds the panel window destroy path", () => {
    const file = {
      path: "src-tauri/src/panel.rs",
      text: "fn close_panel_window(window: &WebviewWindow) {\n    window.destroy().map_err(|e| e.to_string())\n}",
    };
    expect(findClosePathUsages(file)).toEqual([
      { file: "src-tauri/src/panel.rs", line: 2, kind: "window destroy" },
    ]);
  });

  it("finds a window destroy chained across lines", () => {
    const file = {
      path: "src/main.ts",
      text: "void getCurrentWindow()\n  .destroy();",
    };
    expect(findClosePathUsages(file)).toEqual([
      { file: "src/main.ts", line: 2, kind: "window destroy" },
    ]);
  });

  it("ignores unrelated object destroy methods", () => {
    const file = {
      path: "src/components/terminal-view.ts",
      text: [
        "dropdown.destroy();",
        "ghost.destroy();",
        "this.dropdown?.destroy();",
        "this.ghostText?.destroy();",
      ].join("\n"),
    };
    expect(findClosePathUsages(file)).toEqual([]);
  });

  it("tracks a window held in a variable without a window-like name", () => {
    const file = {
      path: "src/lib/panel.ts",
      text: ['const panel = await WebviewWindow.getByLabel("panel");', "panel.destroy();"].join(
        "\n",
      ),
    };
    expect(findClosePathUsages(file)).toEqual([
      { file: "src/lib/panel.ts", line: 2, kind: "window destroy" },
    ]);
  });

  it("ignores close-path text in comments", () => {
    const file = {
      path: "src/main.ts",
      text: [
        "// getCurrentWindow().destroy()",
        "/* window.onCloseRequested(handler) */",
        "const a = 1;",
      ].join("\n"),
    };
    expect(findClosePathUsages(file)).toEqual([]);
  });
});

describe("checkWindowCapabilities", () => {
  it("passes when close-path usage is covered by the permission", () => {
    const result = check([
      {
        path: "src/main.ts",
        text: "getCurrentWindow().onCloseRequested(handler);\ngetCurrentWindow().destroy();",
      },
      { path: "src-tauri/src/panel.rs", text: "window.destroy();" },
    ]);
    expect(result.problems).toEqual([]);
    expect(result.usages).toHaveLength(3);
    expect(result.permissionPresent).toBe(true);
  });

  it("passes when only unrelated destroys exist and the permission is absent", () => {
    const result = check(
      [
        {
          path: "src/components/terminal-view.ts",
          text: "this.dropdown?.destroy();\nthis.ghostText?.destroy();",
        },
      ],
      capabilities(["core:default"]),
    );
    expect(result.problems).toEqual([]);
    expect(result.usages).toEqual([]);
    expect(result.permissionPresent).toBe(false);
  });

  it("passes when there is no close-path usage", () => {
    const result = check([], capabilities([]));
    expect(result.problems).toEqual([]);
    expect(result.usages).toEqual([]);
  });

  it("fails when onCloseRequested and destroy are used without the permission", () => {
    const result = check(
      [
        {
          path: "src/main.ts",
          text: "getCurrentWindow().onCloseRequested(handler);\ngetCurrentWindow().destroy();",
        },
      ],
      capabilities(["core:default"]),
    );
    expect(result.problems).toHaveLength(2);
    expect(result.problems[0]).toContain("src/main.ts:1");
    expect(result.problems[0]).toContain("onCloseRequested");
    expect(result.problems[0]).toContain(REQUIRED_PERMISSION);
    expect(result.problems[1]).toContain("src/main.ts:2");
    expect(result.problems[1]).toContain("window destroy");
    expect(result.problems[1]).toContain(REQUIRED_PERMISSION);
  });

  it("fails when the Rust panel close path exists without the permission", () => {
    const result = check(
      [{ path: "src-tauri/src/panel.rs", text: "fn close() {\n    window.destroy();\n}" }],
      capabilities([]),
    );
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("src-tauri/src/panel.rs:2");
    expect(result.problems[0]).toContain("window destroy");
  });

  it("fails when a multiline window destroy chain lacks the permission", () => {
    const result = check(
      [{ path: "src/main.ts", text: "void getCurrentWindow()\n  .destroy();" }],
      capabilities([]),
    );
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toContain("src/main.ts:2");
    expect(result.problems[0]).toContain("window destroy");
  });

  it("accepts the permission in object form", () => {
    const result = check(
      [{ path: "src/main.ts", text: "getCurrentWindow().destroy();" }],
      capabilities([{ identifier: REQUIRED_PERMISSION }]),
    );
    expect(result.problems).toEqual([]);
  });

  it("fails when the capability file is missing", () => {
    const result = checkWindowCapabilities({ files: [], capabilitiesText: undefined });
    expect(result.problems).toEqual([
      `missing ${CAPABILITIES_FILE}; cannot check ${REQUIRED_PERMISSION}`,
    ]);
  });

  it("fails when the capability file is invalid JSON", () => {
    const result = checkWindowCapabilities({ files: [], capabilitiesText: "{not json" });
    expect(result.problems[0]).toContain(`${CAPABILITIES_FILE}: invalid JSON`);
  });
});
