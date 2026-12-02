import { afterEach, describe, expect, it, vi } from "vitest";
import { Dropdown, type DropdownAnchor } from "./dropdown";
import { setDropdownPosition } from "./dropdown-prefs";
import type { SuggestionResult, TokenMatch } from "./suggestion-engine";
import type { Command, CommandToken } from "./tauri-api";
import { command } from "../../tests/harness";

function makeResult(
  command: Command,
  opts: { prefix?: string; tokenMatch?: TokenMatch | null } = {},
): SuggestionResult {
  return {
    command,
    matchType: opts.tokenMatch ? "token" : "name",
    matchedText: command.name,
    tokenMatch: opts.tokenMatch ?? null,
    ...(opts.prefix ? { prefix: opts.prefix } : {}),
  };
}

function tokenMatchAt(tokens: CommandToken[], index: number, input = ""): TokenMatch {
  return {
    currentTokenIndex: index,
    currentTokenInput: input,
    consumedTokens: tokens.map((_, i) => i).filter((i) => i < index),
    remainingTokens: tokens.slice(index),
    litWordIndex: 0,
    negated: false,
  };
}

const cleanups: Array<() => void> = [];

function makeDropdown(onSelectionChange?: (cmd: Command) => void) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const onAccept = vi.fn();
  const dropdown = new Dropdown(container, onAccept, onSelectionChange ? { onSelectionChange } : {});
  cleanups.push(() => {
    dropdown.destroy();
    container.remove();
  });
  return { dropdown, container, onAccept };
}

/**
 * jsdom has no layout, so fake fixed-height rows and a fixed-height window to
 * exercise the scroll maths. A real browser lays nothing out while the
 * dropdown is display:none, so the stub reports zeros then too.
 */
function stubRowGeometry(rowHeight: number, visibleRows = 8) {
  const proto = HTMLElement.prototype;
  const viewHeight = rowHeight * visibleRows;
  const scrollTops = new WeakMap<HTMLElement, number>();
  const shown = (el: HTMLElement) =>
    (el.closest(".suggestion-dropdown") as HTMLElement | null)?.style.display !== "none";

  const install = (key: string, desc: PropertyDescriptor) => {
    const saved = Object.getOwnPropertyDescriptor(proto, key);
    Object.defineProperty(proto, key, desc);
    cleanups.push(() => {
      if (saved) Object.defineProperty(proto, key, saved);
      else delete (proto as unknown as Record<string, unknown>)[key];
    });
  };

  install("offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (!shown(this) || !this.classList.contains("suggestion-item")) return 0;
      return Number(this.dataset.index ?? "0") * rowHeight;
    },
  });
  install("offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return shown(this) && this.classList.contains("suggestion-item") ? rowHeight : 0;
    },
  });
  install("clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains("suggestion-dropdown") && shown(this) ? viewHeight : 0;
    },
  });
  install("scrollTop", {
    configurable: true,
    get(this: HTMLElement) {
      return scrollTops.get(this) ?? 0;
    },
    set(this: HTMLElement, value: number) {
      scrollTops.set(this, value);
    },
  });
}

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

describe("Dropdown — row rendering", () => {
  it("caps rendered rows at 8 and reports the remainder", () => {
    const { dropdown, container } = makeDropdown();
    const results = Array.from({ length: 10 }, (_, i) => makeResult(command(`cmd${i}`)));

    dropdown.show(results, "");

    expect(container.querySelectorAll(".suggestion-item")).toHaveLength(8);
    expect(container.querySelector(".scroll-indicator")?.textContent).toBe("+2 more");
  });

  it("shows no scroll indicator when every row fits", () => {
    const { dropdown, container } = makeDropdown();
    const results = Array.from({ length: 8 }, (_, i) => makeResult(command(`cmd${i}`)));

    dropdown.show(results, "");

    expect(container.querySelectorAll(".suggestion-item")).toHaveLength(8);
    expect(container.querySelector(".scroll-indicator")).toBeNull();
  });

  it("renders a custom badge only for KB entries that override a bundled one", () => {
    const { dropdown, container } = makeDropdown();

    dropdown.show(
      [makeResult(command("custom-cmd", { overrides: true })), makeResult(command("bundled-cmd"))],
      "",
    );

    const items = container.querySelectorAll(".suggestion-item");
    expect(items[0].querySelectorAll(".badge-custom")).toHaveLength(1);
    expect(items[1].querySelector(".badge-custom")).toBeNull();
  });

  it("renders the remaining tokens as a syntax suffix", () => {
    const tokens: CommandToken[] = [{ lit: "systemctl restart" }, { var: "unit", type: "free" }];
    const cmd = command("systemctl restart", { tokens });
    const { dropdown, container } = makeDropdown();

    dropdown.show([makeResult(cmd, { tokenMatch: tokenMatchAt(tokens, 1) })], "systemctl restart ");

    const suffix = container.querySelector(".suggestion-item .token-suffix");
    expect(suffix?.textContent).toBe("<unit>");
    expect(suffix?.querySelector(".token-var")).not.toBeNull();
  });

  it("does not repeat the command name in the suffix while the name is current", () => {
    const tokens: CommandToken[] = [
      { lit: "scp" },
      { choice: ["-r", "-p", "-C", "-q", "-O", "-3"] },
      { lit: "-P" },
      { var: "port", type: "free" },
    ];
    const cmd = command("scp", { tokens });
    const { dropdown, container } = makeDropdown();

    dropdown.show([makeResult(cmd, { tokenMatch: tokenMatchAt(tokens, 0) })], "s");

    const row = container.querySelector(".suggestion-item")!;
    expect(row.querySelector(".suggestion-name")?.textContent).toBe("scp");
    const suffix = row.querySelector(".token-suffix");
    expect(suffix?.textContent).toBe("[-r | -p | -C | -q | -O | -3] -P <port>");
    expect(suffix?.textContent).not.toContain("scp");
  });

  it("renders no suffix when the command name is the only token", () => {
    const tokens: CommandToken[] = [{ lit: "uptime" }];
    const cmd = command("uptime", { tokens });
    const { dropdown, container } = makeDropdown();

    dropdown.show([makeResult(cmd, { tokenMatch: tokenMatchAt(tokens, 0) })], "u");

    const suffix = container.querySelector(".suggestion-item .token-suffix");
    expect(suffix?.textContent).toBe("");
  });

  it("grows the name highlight as more characters are typed", () => {
    const { dropdown, container } = makeDropdown();
    const ssh = makeResult(command("ssh"));
    const sort = makeResult(command("sort"));

    dropdown.show([ssh, sort], "s");
    const rows = () => container.querySelectorAll(".suggestion-item");

    expect(rows()[0].querySelector(".prefix-match")?.textContent).toBe("s");

    // Typing the second character must move the highlight, not freeze it at
    // the text the dropdown opened with.
    dropdown.updateResults([ssh, sort], "so");

    expect(rows()[0].querySelector(".prefix-match")).toBeNull();
    expect(rows()[1].querySelector(".prefix-match")?.textContent).toBe("so");
  });

  it("keeps the whole name highlighted once a space follows it", () => {
    const { dropdown, container } = makeDropdown();

    dropdown.show([makeResult(command("ss"))], "ss");
    dropdown.updateResults([makeResult(command("ss"))], "ss ");

    expect(container.querySelector(".prefix-match")?.textContent).toBe("ss");
  });

  it("keeps growing the highlight inside a multi-word command name", () => {
    const { dropdown, container } = makeDropdown();
    const show = makeResult(command("show interfaces"));

    dropdown.show([show], "show");
    expect(container.querySelector(".prefix-match")?.textContent).toBe("show");

    dropdown.updateResults([show], "show in");
    expect(container.querySelector(".prefix-match")?.textContent).toBe("show in");

    dropdown.updateResults([show], "show int");
    expect(container.querySelector(".prefix-match")?.textContent).toBe("show int");
  });

  it("stops the highlight at the name boundary when arguments follow", () => {
    const { dropdown, container } = makeDropdown();

    dropdown.show([makeResult(command("show interfaces"))], "show interfaces status");

    expect(container.querySelector(".prefix-match")?.textContent).toBe("show interfaces");
  });

  it("skips the typed-text highlight on prefix-command rows", () => {
    const prefixRow = makeResult(command("systemctl restart"), { prefix: "sudo" });
    const plainRow = makeResult(command("system status"));
    const { dropdown, container } = makeDropdown();

    dropdown.show([prefixRow, plainRow], "system");

    const items = container.querySelectorAll(".suggestion-item");
    expect(items[0].querySelector(".prefix-match")).toBeNull();
    expect(items[1].querySelectorAll(".prefix-match")).toHaveLength(1);
    expect(container.querySelectorAll(".prefix-match")).toHaveLength(1);
  });
});

describe("Dropdown — selection", () => {
  it("moves the single .selected row with navigation", () => {
    const { dropdown, container } = makeDropdown();
    dropdown.show(
      [command("alpha"), command("beta"), command("gamma")].map((c) => makeResult(c)),
      "",
    );

    const selectedIndex = () => {
      const selected = container.querySelectorAll(".suggestion-item.selected");
      expect(selected).toHaveLength(1);
      return (selected[0] as HTMLElement).dataset.index;
    };

    expect(selectedIndex()).toBe("0");
    dropdown.moveDown();
    expect(selectedIndex()).toBe("1");
    dropdown.moveDown();
    expect(selectedIndex()).toBe("2");
    dropdown.moveUp();
    expect(selectedIndex()).toBe("1");
  });

  it("repaints the highlight between the existing rows instead of re-rendering", () => {
    const { dropdown, container } = makeDropdown();
    dropdown.show([makeResult(command("alpha")), makeResult(command("beta"))], "");
    const before = [...container.querySelectorAll<HTMLElement>(".suggestion-item")];

    dropdown.moveDown();

    const after = container.querySelectorAll<HTMLElement>(".suggestion-item");
    // Same nodes: a re-render would put fresh rows under a resting pointer and
    // could hand the selection back to the hovered row.
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[1].classList.contains("selected")).toBe(true);
    expect(after[0].classList.contains("selected")).toBe(false);
  });
});

describe("Dropdown — selection reporting", () => {
  it("reports the top command when the list opens", () => {
    const onSelectionChange = vi.fn();
    const { dropdown } = makeDropdown(onSelectionChange);

    dropdown.show([makeResult(command("alpha")), makeResult(command("beta"))], "");

    expect(onSelectionChange).toHaveBeenCalledTimes(1);
    expect(onSelectionChange.mock.calls[0][0].name).toBe("alpha");
  });

  it("reports each arrow move once, and nothing after hide()", () => {
    const onSelectionChange = vi.fn();
    const { dropdown } = makeDropdown(onSelectionChange);
    dropdown.show(
      [command("alpha"), command("beta"), command("gamma")].map((c) => makeResult(c)),
      "",
    );
    onSelectionChange.mockClear();

    dropdown.moveDown();
    dropdown.moveUp();
    dropdown.hide();

    expect(onSelectionChange.mock.calls.map((call) => call[0].name)).toEqual(["beta", "alpha"]);
  });
});

describe("Dropdown — hover selection", () => {
  const hover = (container: HTMLElement, index: number) => {
    const row = container.querySelector<HTMLElement>(`.suggestion-item[data-index="${index}"]`)!;
    row.dispatchEvent(new MouseEvent("mouseenter"));
  };

  it("moves the selection and reports it without accepting", () => {
    const onSelectionChange = vi.fn();
    const { dropdown, container, onAccept } = makeDropdown(onSelectionChange);
    dropdown.show(
      [command("alpha"), command("beta"), command("gamma")].map((c) => makeResult(c)),
      "",
    );
    onSelectionChange.mockClear();

    hover(container, 2);

    const selected = container.querySelectorAll(".suggestion-item.selected");
    expect(selected).toHaveLength(1);
    expect((selected[0] as HTMLElement).dataset.index).toBe("2");
    expect(onSelectionChange.mock.calls.map((call) => call[0].name)).toEqual(["gamma"]);
    expect(onAccept).not.toHaveBeenCalled();
    expect(dropdown.isVisible()).toBe(true);
  });

  it("stays quiet when the pointer enters the already-selected row", () => {
    const onSelectionChange = vi.fn();
    const { dropdown, container } = makeDropdown(onSelectionChange);
    dropdown.show([makeResult(command("alpha")), makeResult(command("beta"))], "");
    onSelectionChange.mockClear();

    hover(container, 0);

    expect(onSelectionChange).not.toHaveBeenCalled();
  });

  it("highlights the hovered choice row but reports the parent command", () => {
    const onSelectionChange = vi.fn();
    const tokens = systemctlTokens();
    const { dropdown, container, onAccept } = makeDropdown(onSelectionChange);
    dropdown.show([systemctlResult(tokens)], "systemctl ");
    onSelectionChange.mockClear();

    hover(container, 2);

    const selected = container.querySelectorAll(".choice-row.selected");
    expect(selected).toHaveLength(1);
    expect((selected[0] as HTMLElement).dataset.index).toBe("2");
    // Rows are option words: the panel subject stays the parent command.
    expect(onSelectionChange.mock.calls.map((call) => call[0].name)).toEqual(["systemctl"]);
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("ignores a hovered choice row the typed word cannot complete to", () => {
    const onSelectionChange = vi.fn();
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown(onSelectionChange);
    // Only "stop" (index 2) can complete "sto"; row 0 is not selectable.
    dropdown.show([systemctlResult(tokens, "sto")], "systemctl sto");
    onSelectionChange.mockClear();

    hover(container, 0);

    expect((container.querySelector(".choice-row.selected") as HTMLElement).dataset.index).toBe("2");
    expect(onSelectionChange).not.toHaveBeenCalled();
  });
});

describe("Dropdown — capped list scrolling", () => {
  it("scrolls the selected command row into the visible window", () => {
    const { dropdown, container } = makeDropdown();
    const list = container.querySelector<HTMLElement>(".suggestion-dropdown")!;
    stubRowGeometry(32, 1);

    dropdown.show(
      [command("alpha"), command("beta"), command("gamma")].map((c) => makeResult(c)),
      "",
    );
    expect(list.scrollTop).toBe(0);

    // Two Down presses select a row below the one-row window; Tab must not
    // accept a row the user cannot see.
    dropdown.moveDown();
    dropdown.moveDown();
    expect(list.scrollTop).toBe(64);

    dropdown.moveUp();
    expect(list.scrollTop).toBe(32);
    dropdown.moveUp();
    expect(list.scrollTop).toBe(0);
  });
});

describe("Dropdown — mouse accept", () => {
  it("accepts the clicked row's payload, not row 0's", () => {
    const alphaTokens: CommandToken[] = [{ lit: "alpha" }];
    const betaTokens: CommandToken[] = [{ lit: "beta" }];
    const alpha = makeResult(command("alpha", { tokens: alphaTokens }), {
      tokenMatch: tokenMatchAt(alphaTokens, 0),
    });
    const beta = makeResult(command("beta", { tokens: betaTokens }), {
      tokenMatch: tokenMatchAt(betaTokens, 0),
    });
    const { dropdown, container, onAccept } = makeDropdown();

    dropdown.show([alpha, beta], "");

    const row = container.querySelector<HTMLElement>('.suggestion-item[data-index="1"]');
    expect(row).not.toBeNull();
    row!.click();

    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept.mock.calls[0][0].name).toBe("beta");
    expect(onAccept.mock.calls[0][1]).toEqual({ kind: "literal", text: "beta" });
    expect(dropdown.isVisible()).toBe(false);
  });
});

const SYSTEMCTL_OPTIONS = [
  "status", "start", "stop", "restart", "reload", "enable", "disable", "mask",
  "unmask", "is-active", "is-enabled", "list-units", "list-unit-files", "daemon-reload",
];

const SYSTEMCTL_DESCRIPTIONS: Record<string, string> = {
  status: "Show unit status and recent log lines",
  start: "Start a unit",
  stop: "Stop a unit",
  restart: "Restart a unit",
  reload: "Reload the service's own config",
  enable: "Enable at boot (does not start now)",
  disable: "Disable at boot",
  mask: "Prevent the unit from ever starting",
  unmask: "Undo mask",
  "is-active": "Check whether a unit is running",
  "is-enabled": "Check boot-time enablement",
  "list-units": "List loaded units",
  "list-unit-files": "List installed unit files",
  "daemon-reload": "Reload systemd's unit files",
};

function systemctlTokens(): CommandToken[] {
  return [
    { lit: "systemctl" },
    { choice: [...SYSTEMCTL_OPTIONS], descriptions: { ...SYSTEMCTL_DESCRIPTIONS } },
    { lit: "--now", optional: true },
    { var: "unit", type: "free", optional: true },
  ];
}

function systemctlResult(tokens: CommandToken[], currentTokenInput = ""): SuggestionResult {
  return makeResult(command("systemctl", { tokens }), {
    tokenMatch: tokenMatchAt(tokens, 1, currentTokenInput),
  });
}

describe("Dropdown — choice mode", () => {
  it("renders one .choice-row per allowed word with its KB description", () => {
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown();

    dropdown.show([systemctlResult(tokens)], "systemctl ");

    const rows = container.querySelectorAll(".suggestion-item.choice-row");
    expect(rows).toHaveLength(SYSTEMCTL_OPTIONS.length);
    expect(container.querySelector(".scroll-indicator")).toBeNull();
    expect(container.querySelector(".badge-custom")).toBeNull();

    rows.forEach((row, i) => {
      const word = SYSTEMCTL_OPTIONS[i];
      expect(row.querySelector(".suggestion-name")?.textContent).toBe(word);
      expect(row.querySelector(".choice-desc")?.textContent).toBe(SYSTEMCTL_DESCRIPTIONS[word]);
    });
  });

  it("shows the custom-override badge once above the option rows", () => {
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown();
    const custom = command("systemctl", { tokens, overrides: true });

    dropdown.show([makeResult(custom, { tokenMatch: tokenMatchAt(tokens, 1) })], "systemctl ");

    expect(container.querySelectorAll(".badge-custom")).toHaveLength(1);
    expect(container.querySelector(".choice-header .badge-custom")?.textContent).toBe("custom");
    expect(container.querySelector(".choice-row .badge-custom")).toBeNull();
  });

  it("scrolls the selected row into the eight-row window", () => {
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown();
    const list = container.querySelector<HTMLElement>(".suggestion-dropdown")!;
    const rowHeight = 32;
    stubRowGeometry(rowHeight);

    dropdown.show([systemctlResult(tokens)], "systemctl ");
    expect(list.classList.contains("choice-mode")).toBe(true);
    expect(list.scrollTop).toBe(0);

    // Rows 9+ sit below the eight-row cap; the selection must stay on screen.
    for (let i = 0; i < 8; i++) dropdown.moveDown();
    expect((container.querySelector(".choice-row.selected") as HTMLElement).dataset.index).toBe("8");
    expect(list.scrollTop).toBe(rowHeight);

    dropdown.moveUp();
    expect(list.scrollTop).toBe(rowHeight);

    for (let i = 0; i < 7; i++) dropdown.moveUp();
    expect(list.scrollTop).toBe(0);
  });

  it("opens with the first compatible choice scrolled into view", () => {
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown();
    const list = container.querySelector<HTMLElement>(".suggestion-dropdown")!;
    const rowHeight = 32;
    stubRowGeometry(rowHeight);

    // "daemon" only completes to daemon-reload, the last of 14 rows, so the
    // initial selection starts below the fold.
    dropdown.show([systemctlResult(tokens, "daemon")], "systemctl daemon");

    expect((container.querySelector(".choice-row.selected") as HTMLElement).dataset.index).toBe("13");
    expect(list.scrollTop).toBe(14 * rowHeight - 8 * rowHeight);
  });

  it("moves .selected between choice rows and wraps like listbox-nav", () => {
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown();
    dropdown.show([systemctlResult(tokens)], "systemctl ");

    const selectedIndex = () => {
      const selected = container.querySelectorAll(".choice-row.selected");
      expect(selected).toHaveLength(1);
      return (selected[0] as HTMLElement).dataset.index;
    };

    expect(selectedIndex()).toBe("0");
    dropdown.moveDown();
    expect(selectedIndex()).toBe("1");
    dropdown.moveDown();
    expect(selectedIndex()).toBe("2");
    dropdown.moveUp();
    expect(selectedIndex()).toBe("1");
    dropdown.moveUp();
    expect(selectedIndex()).toBe("0");
    dropdown.moveUp();
    expect(selectedIndex()).toBe(String(SYSTEMCTL_OPTIONS.length - 1));
    dropdown.moveDown();
    expect(selectedIndex()).toBe("0");
  });

  it("sends the full word when none of it has been typed", () => {
    const tokens = systemctlTokens();
    const { dropdown, container, onAccept } = makeDropdown();
    dropdown.show([systemctlResult(tokens)], "systemctl ");

    container.querySelector<HTMLElement>('.choice-row[data-index="1"]')!.click();

    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onAccept.mock.calls[0][0].name).toBe("systemctl");
    expect(onAccept.mock.calls[0][1]).toEqual({
      kind: "choice",
      options: SYSTEMCTL_OPTIONS,
      pick: "start",
    });
    expect(dropdown.isVisible()).toBe(false);
  });

  it("sends only the merged remainder when part of the word is typed", () => {
    const tokens = systemctlTokens();
    const { dropdown, container, onAccept } = makeDropdown();
    dropdown.show([systemctlResult(tokens, "sta")], "systemctl sta");

    container.querySelector<HTMLElement>('.choice-row[data-index="1"]')!.click();

    expect(onAccept.mock.calls[0][1]).toEqual({
      kind: "choice",
      options: SYSTEMCTL_OPTIONS,
      pick: "rt",
    });
  });

  it("merges from the live token match on the keyboard accept path", () => {
    const tokens = systemctlTokens();
    const { dropdown } = makeDropdown();
    // Opened before "sta" was typed, so the cached prefix is stale by design.
    dropdown.show([systemctlResult(tokens)], "systemctl ");
    dropdown.updateResults([systemctlResult(tokens, "sta")]);

    dropdown.moveDown();
    const selected = dropdown.getSelected();
    expect(selected?.command.name).toBe("systemctl");
    expect(dropdown.getSelectedPayload()).toEqual({
      kind: "choice",
      options: SYSTEMCTL_OPTIONS,
      pick: "rt",
    });
  });

  it("keeps the arrow-key position while the partial word still completes that row", () => {
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown();
    dropdown.show([systemctlResult(tokens)], "systemctl ");
    dropdown.moveDown();

    dropdown.updateResults([systemctlResult(tokens, "sta")]);

    const selected = container.querySelectorAll(".choice-row.selected");
    expect(selected).toHaveLength(1);
    expect((selected[0] as HTMLElement).dataset.index).toBe("1");
  });

  it("moves the selection to a row the partial word can complete", () => {
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown();
    dropdown.show([systemctlResult(tokens)], "systemctl ");
    dropdown.moveDown();
    dropdown.moveDown();

    // "sta" rules out "stop", so the selection cannot stay on it.
    dropdown.updateResults([systemctlResult(tokens, "sta")]);

    const selected = container.querySelectorAll(".choice-row.selected");
    expect((selected[0] as HTMLElement).dataset.index).toBe("0");
  });

  it("keeps every row visible but marks the ones the partial word rules out", () => {
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown();
    dropdown.show([systemctlResult(tokens, "sta")], "systemctl sta");

    const rows = container.querySelectorAll<HTMLElement>(".choice-row");
    expect(rows).toHaveLength(SYSTEMCTL_OPTIONS.length);
    expect(rows[0].getAttribute("aria-disabled")).toBeNull();
    expect(rows[1].getAttribute("aria-disabled")).toBeNull();
    expect(rows[2].getAttribute("aria-disabled")).toBe("true");
  });

  it("skips rows the partial word cannot complete when navigating", () => {
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown();
    dropdown.show([systemctlResult(tokens, "sta")], "systemctl sta");

    const selectedIndex = () => {
      const selected = container.querySelectorAll(".choice-row.selected");
      expect(selected).toHaveLength(1);
      return (selected[0] as HTMLElement).dataset.index;
    };

    expect(selectedIndex()).toBe("0");
    dropdown.moveDown();
    expect(selectedIndex()).toBe("1");
    dropdown.moveDown();
    expect(selectedIndex()).toBe("0");
    dropdown.moveUp();
    expect(selectedIndex()).toBe("1");
  });

  it("ignores clicks on rows the partial word cannot complete", () => {
    const tokens = systemctlTokens();
    const { dropdown, container, onAccept } = makeDropdown();
    dropdown.show([systemctlResult(tokens, "sta")], "systemctl sta");

    container.querySelector<HTMLElement>('.choice-row[data-index="2"]')!.click();

    // Accepting "stop" here would leave "systemctl stastop" on the wire.
    expect(onAccept).not.toHaveBeenCalled();
    const selected = container.querySelectorAll(".choice-row.selected");
    expect((selected[0] as HTMLElement).dataset.index).toBe("0");
  });

  it("returns to command rows when the current token is no longer a choice", () => {
    const tokens = systemctlTokens();
    const { dropdown, container } = makeDropdown();
    dropdown.show([systemctlResult(tokens)], "systemctl ");
    expect(container.querySelectorAll(".choice-row")).toHaveLength(SYSTEMCTL_OPTIONS.length);

    dropdown.updateResults([
      makeResult(command("systemctl", { tokens }), { tokenMatch: tokenMatchAt(tokens, 2) }),
    ]);

    expect(container.querySelector(".choice-row")).toBeNull();
    expect(container.querySelectorAll(".suggestion-item")).toHaveLength(1);
    expect(
      container.querySelector(".suggestion-dropdown")!.classList.contains("choice-mode"),
    ).toBe(false);
  });

  it("hides when the choice results disappear", () => {
    const tokens = systemctlTokens();
    const { dropdown } = makeDropdown();
    dropdown.show([systemctlResult(tokens)], "systemctl ");

    dropdown.updateResults([]);

    expect(dropdown.isVisible()).toBe(false);
  });
});

describe("Dropdown — cursor anchoring", () => {
  function makeAnchoredDropdown(anchor: DropdownAnchor) {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const dropdown = new Dropdown(container, vi.fn(), { anchor: () => anchor });
    const el = container.querySelector(".suggestion-dropdown") as HTMLElement;
    // jsdom has no layout; the sheet's measured width is what the positioning
    // maths reads, so pin it for the test.
    Object.defineProperty(el, "offsetWidth", { configurable: true, value: 320 });
    cleanups.push(() => {
      dropdown.destroy();
      container.remove();
    });
    return { dropdown, el };
  }

  const anchor: DropdownAnchor = {
    col: 4,
    row: 2,
    cellWidth: 10,
    cellHeight: 20,
    containerWidth: 800,
    containerHeight: 400,
    originX: 8,
    originY: 8,
  };

  /** jsdom lays nothing out; pin the choice header's rendered height. */
  function stubHeaderHeight(height: number) {
    const proto = HTMLElement.prototype;
    const saved = Object.getOwnPropertyDescriptor(proto, "offsetHeight");
    Object.defineProperty(proto, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("choice-header") ? height : 0;
      },
    });
    cleanups.push(() => {
      if (saved) Object.defineProperty(proto, "offsetHeight", saved);
      else delete (proto as unknown as Record<string, unknown>).offsetHeight;
    });
  }

  it("anchors to the cursor column, one row below the cursor line", () => {
    const { dropdown, el } = makeAnchoredDropdown(anchor);

    dropdown.show([command("alpha"), command("beta")].map((c) => makeResult(c)), "");

    // Column 4 of a 10px grid, inset 8px; row 2 ends at 68px, plus the 2px gap.
    expect(el.style.left).toBe("48px");
    expect(el.style.top).toBe("70px");
    expect(el.classList.contains("suggestion-dropdown--above")).toBe(false);
    expect(el.style.maxHeight).toBe("");
  });

  it("flips above and caps the height when the space below is short", () => {
    const { dropdown, el } = makeAnchoredDropdown({ ...anchor, containerHeight: 80 });

    dropdown.show([command("alpha"), command("beta")].map((c) => makeResult(c)), "");

    expect(el.classList.contains("suggestion-dropdown--above")).toBe(true);
    // Above the cursor row's top edge (48px), minus the gap and the cap.
    expect(el.style.top).toBe("8px");
    expect(el.style.maxHeight).toBe("38px");
  });

  it("clears the inline geometry on hide", () => {
    const { dropdown, el } = makeAnchoredDropdown(anchor);
    dropdown.show([makeResult(command("alpha"))], "");

    dropdown.hide();

    expect(el.style.top).toBe("");
    expect(el.style.left).toBe("");
    expect(el.style.maxHeight).toBe("");
    expect(el.classList.contains("suggestion-dropdown--above")).toBe(false);
  });

  it("pins the column to the left edge when the preference is fixed", () => {
    setDropdownPosition("fixed");
    try {
      const { dropdown, el } = makeAnchoredDropdown(anchor);

      dropdown.show([command("alpha"), command("beta")].map((c) => makeResult(c)), "");

      // Fixed left: the grid origin, not the cursor's column. Vertical
      // placement is unchanged, so it still opens below the cursor row.
      expect(el.style.left).toBe("8px");
      expect(el.style.top).toBe("70px");
    } finally {
      setDropdownPosition("cursor");
    }
  });

  it("reserves the choice header height when it flips above", () => {
    stubHeaderHeight(20);
    const tokens = systemctlTokens();
    const custom = command("systemctl", { tokens, overrides: true });
    const { dropdown, el } = makeAnchoredDropdown({ ...anchor, row: 18 });

    dropdown.show(
      [makeResult(custom, { tokenMatch: tokenMatchAt(tokens, 1) })],
      "systemctl ",
    );

    expect(el.classList.contains("suggestion-dropdown--above")).toBe(true);
    // Eight capped rows at the 20px fallback plus the 20px header, bottom
    // anchored to the cursor row's top edge (368px) minus the 2px gap.
    expect(el.style.top).toBe("186px");
    expect(el.style.maxHeight).toBe("");
  });
});

describe("Dropdown — arrival settle", () => {
  // updateResults() re-renders on every keystroke while the dropdown is open,
  // so the entrance belongs to the closed→open edge only.
  it("marks the open edge, not a results update, and re-arms after hiding", () => {
    const { dropdown, container } = makeDropdown();
    const el = container.querySelector(".suggestion-dropdown") as HTMLElement;

    dropdown.show([makeResult(command("show"))], "sh");
    expect(el.classList.contains("suggestion-dropdown--enter")).toBe(true);

    el.classList.remove("suggestion-dropdown--enter");
    dropdown.updateResults([
      makeResult(command("show")),
      makeResult(command("shutdown")),
    ]);
    expect(el.classList.contains("suggestion-dropdown--enter")).toBe(false);

    dropdown.hide();
    dropdown.show([makeResult(command("show"))], "sh");
    expect(el.classList.contains("suggestion-dropdown--enter")).toBe(true);
  });
});
