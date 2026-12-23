import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import {
  acceptHostKeyIfNeeded,
  actOn,
  buildApp,
  clearToasts,
  expandNavGroup,
  invoke,
  openNavSection,
  parseJobs,
  pause,
  runCase,
  runSuite,
  runUnderXvfb,
  sendKeys,
  setInput,
  switchToWindow,
  terminalText,
  waitFor,
  waitForNoWindow,
  waitForProcessExit,
  waitForSelector,
  waitForTerminal,
  waitForToast,
  waitForWindowCount,
  windowHandles,
  SESSION_GONE,
  WAIT_MS,
} from "./lib/harness.mjs";

// ─── Mutation categories (issue #89) ─────────────────────────────────
//
// Every category is a deliberate regression applied inside the app process
// (COMND_SMOKE_MUTATION), and each must make exactly one named assertion fail.
// The category is passed to the frontend through test_smoke_mutation so an
// assertion can prove the mutation actually ran; a broken seam would otherwise
// let an unmutated app satisfy the expected-failure match.
const MUTATION_CATEGORIES = [
  "ssh_send",
  "focus",
  "name",
  "layout",
  "suggestion",
  "kb-layout",
  "terminal-sidebar-layout",
];

function parseMutation(argv) {
  const equals = argv.find((arg) => arg.startsWith("--mutation="));
  const bare = argv.includes("--mutation");
  if (equals && bare) {
    console.error("--mutation takes its categories in one value: pass either --mutation or --mutation=<category>");
    process.exit(2);
  }
  if (!equals) {
    // A bare --mutation keeps its original meaning (ssh_send), so
    // `npm run smoke:mutation` keeps proving the SSH send path drops input.
    return bare ? ["ssh_send"] : null;
  }
  const value = equals.slice("--mutation=".length);
  // `all`, and comma lists, exist so one process can prove every category after
  // a single app build: a separate invocation per category re-runs the whole
  // `tauri build` to drive one ~20s scenario.
  if (value === "all") return [...MUTATION_CATEGORIES];
  const categories = value.split(",").map((category) => category.trim()).filter(Boolean);
  // `--mutation=` or `--mutation=,` would otherwise run zero categories and
  // "succeed" without proving anything.
  if (categories.length === 0) {
    console.error(
      `--mutation= needs at least one category; `
      + `expected one of ${MUTATION_CATEGORIES.join(", ")}, or all`,
    );
    process.exit(2);
  }
  const unknown = categories.find((category) => !MUTATION_CATEGORIES.includes(category));
  if (unknown !== undefined) {
    console.error(
      `Unknown mutation category ${JSON.stringify(unknown)}; `
      + `expected one of ${MUTATION_CATEGORIES.join(", ")}, or all`,
    );
    process.exit(2);
  }
  return categories;
}

const mutationCategories = parseMutation(process.argv);

// CI runs the full suite and then the mutation sweep as two steps of one job,
// so the second step starts from the binary the first one built. Rebuilding
// there recompiles the crate for nothing.
const skipBuild = process.argv.includes("--no-build");

// Each frontend mutation category must break exactly one scenario, and the
// failure it produces must also prove the mutation was applied. A category
// whose scenario passes is a regression in the assertion, not a pass.
const MUTATION_CASES = {
  focus: {
    scenario: "keyboard-focus",
    expectedFailure: /Keyboard focus: .* has no visible focus indicator[\s\S]*mutation activation: focus applied/,
  },
  name: {
    scenario: "accessible-names-toasts",
    expectedFailure: /Accessible names: .*control\(s\) has no accessible name[\s\S]*mutation activation: name applied/,
  },
  layout: {
    scenario: "sidebar-pty-resize",
    expectedFailure: /Sidebar resize: .*did not shrink the terminal[\s\S]*mutation activation: layout applied/,
  },
  // Scoped to the prefix path (stripPrefix stops stripping) so the ghost and
  // dropdown assertions in `suggestion-accept` and `dropdown-click` stay green:
  // only `prefix-suggestion` types a prefix command. The matched message is the
  // missing-ghost timeout itself, so a later failure in the same scenario (a
  // stalled mock, say) cannot stand in for a proven broken prefix.
  suggestion: {
    scenario: "prefix-suggestion",
    expectedFailure: /Prefix suggestion: expected the ghost to show 'ctl'[\s\S]*mutation activation: suggestion applied/,
  },
  // Issue #133: KB and side-panel control geometry. Each mutation moves one
  // screen's controls off the window, so the scenario's own in-window box
  // assertion must fail; the hit-test and scroll-width assertions cover the
  // cases CSS cannot fake (an element that is on screen but covered).
  "kb-layout": {
    scenario: "kb-layout",
    expectedFailure: /KB layout: .* is outside the window[\s\S]*mutation activation: kb-layout applied/,
  },
  "terminal-sidebar-layout": {
    scenario: "terminal-sidebar-layout",
    expectedFailure: /Terminal sidebar layout: .* is outside the window[\s\S]*mutation activation: terminal-sidebar-layout applied/,
  },
};

// The suite's environment: a mutation run makes the app misbehave on purpose,
// so a passing check cannot be satisfied by a silent or broken app. The NetBox
// token is seeded because CI has no OS keyring; the accessibility scenarios
// that open the NetBox configure dialog need it.
const sshSuite = {
  env: {
    COMND_TEST_MOCK_NETBOX_TOKEN: "nbt_smoke.token",
    // The app must never launch a browser on its own, and a deliberate launch
    // (the seam proof below) must not open one on the runner either. The app
    // still counts the launch before suppressing it.
    COMND_SMOKE_NO_BROWSER: "1",
  },
  // The accessibility scenarios may start the NetBox mock as well, so stop
  // whichever mock is running instead of only the SSH one. Both Rust commands
  // return Ok when nothing is running, so a rejection here is a real failure.
  async teardown(browser) {
    const results = await Promise.allSettled([
      invoke(browser, "test_stop_mock_server"),
      invoke(browser, "test_stop_netbox_server"),
    ]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
  },
};

/** The suite for one mutation category: that run's app misbehaves on purpose. */
const mutationSuite = (category) => ({
  ...sshSuite,
  env: { ...sshSuite.env, COMND_SMOKE_MUTATION: category },
});

async function readBytes(browser) {
  return Array.from(await invoke(browser, "test_smoke_received"));
}

// Zero bytes at the mock cannot distinguish "the app dropped the input" from
// "the frontend never sent it" (issue #78). The app reports how many bytes its
// drop branch discarded, and only a non-zero count proves the mutation ran.
async function mutationActivation(browser) {
  try {
    const dropped = await invoke(browser, "test_smoke_mutation_drops");
    return dropped > 0
      ? `mutation activation: ssh_send dropped ${dropped} bytes`
      : "mutation activation missing: ssh_send drop never ran (0 bytes dropped)";
  } catch (error) {
    return `mutation activation unavailable: ${error.message}`;
  }
}

function escapeBytes(bytes) {
  return `[${bytes.map((byte) => (byte === 0x09 ? "0x09" : byte >= 0x20 && byte < 0x7f
    ? JSON.stringify(String.fromCharCode(byte))
    : `0x${byte.toString(16).padStart(2, "0")}`)).join(" ")}]`;
}

async function inputState(browser) {
  return browser.execute(() => {
    const style = (selector) => {
      const el = document.querySelector(selector);
      // getClientRects() is empty when an ancestor is hidden, which
      // getComputedStyle() alone would miss.
      return !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== "none";
    };
    return {
      ghost: style(".ghost-text"),
      ghostText: document.querySelector(".ghost-text")?.textContent ?? null,
      dropdown: style(".suggestion-dropdown"),
      focused: document.activeElement?.className ?? null,
      connected: !!document.querySelector('.session-tab[data-status="connected"]'),
      banner: style(".tv-banner"),
      hostList: style(".hs-host-list"),
      overlayError: style(".tv-overlay-error"),
    };
  }).catch(() => null);
}

async function waitForBytes(browser, length, behavior) {
  const expectation = `${behavior}: Mock host did not receive ${length} bytes`;
  try {
    await browser.waitUntil(async () => (await readBytes(browser)).length >= length, {
      timeout: WAIT_MS,
      interval: 50,
      timeoutMsg: expectation,
    });
  } catch (error) {
    // A failed read must not look like a successful read of zero bytes, or the
    // mutation matcher would accept a run that never proved the mock got nothing.
    const received = await readBytes(browser).catch(() => null);
    const observed = received
      ? `mock received ${received.length} bytes ${escapeBytes(received)}`
      : "mock byte count unavailable";
    throw new Error(
      `${expectation}; ${observed}; `
      + `input state ${JSON.stringify(await inputState(browser))} (waitUntil: ${error.message})`,
    );
  }
  return readBytes(browser);
}

function assertBytes(actual, expected, behavior) {
  assert.deepEqual(
    actual,
    expected,
    `${behavior}: expected [${expected.join(" ")}], received [${actual.join(" ")}]`,
  );
}

function countOccurrences(text, value) {
  return text.split(value).length - 1;
}

/**
 * Dispatch a paste at xterm's helper textarea — the node xterm itself listens
 * on — so a broken gate would reach `onData` exactly as a real paste does.
 * WebDriver has no clipboard API, so the event carries a DataTransfer built in
 * the page; the app reads `clipboardData` the same way for either.
 */
async function pasteText(browser, text) {
  await browser.execute((value) => {
    const target = document.querySelector(".xterm-helper-textarea")
      ?? document.querySelector(".xterm");
    if (!target) throw new Error("paste target not found");
    const data = new DataTransfer();
    data.setData("text/plain", value);
    let event;
    try {
      event = new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      });
    } catch {
      event = new Event("paste", { bubbles: true, cancelable: true });
    }
    // WebKit has ignored the init member on some versions; the listener only
    // needs the property to exist.
    if (!event.clipboardData) {
      Object.defineProperty(event, "clipboardData", { value: data });
    }
    target.dispatchEvent(event);
  }, text);
}

// ─── Keyboard, focus and accessibility helpers (issue #89) ───────────
//
// These assert behaviour the specs require (docs/specs/accessibility.md,
// 07-keyboard-shortcuts.md, 03-ui-visual-design.md). A passing run is evidence
// that those assertions hold in this build; it is not a WCAG 2.1 AA
// conformance claim, and an automated scan cannot replace manual review.

/**
 * Install page-side probes once per page load.
 *
 * The probes are re-installed after every refresh because a navigation throws
 * the window object away.
 */
async function installSmokeHelpers(browser) {
  await browser.execute(() => {
    // A focus ring drawn with a CSS transition is still animating when the
    // style is read straight after the key press, so the read records the
    // ring's starting width (0px) instead of the settled one. Removing
    // transitions does not change a settled computed value, it only removes
    // the wait, so this is injected once per document, before any walk.
    if (!document.getElementById("comnd-smoke-no-transitions")) {
      const style = document.createElement("style");
      style.id = "comnd-smoke-no-transitions";
      style.textContent = "*, *::before, *::after { transition: none !important; }";
      document.head.append(style);
    }

    if (window.__comndSmoke) return;

    // xterm renders its own accessibility tree; it is not app markup.
    const SKIP = ".xterm";

    // Roles that describe a container rather than a control: they are allowed
    // to take their name from their contents or to have none.
    const CONTAINER_ROLES = new Set([
      "presentation", "none", "generic", "group", "list", "listbox", "listitem",
      "radiogroup", "tablist", "tabpanel", "toolbar", "navigation", "region",
      "status", "log", "alert", "menu", "menubar", "menuitem", "progressbar",
      "separator", "application", "document",
    ]);

    const INTERACTIVE = [
      "a[href]", "area[href]", "button", "input", "select", "textarea",
      "summary", "iframe", "[contenteditable='true']", "[tabindex]",
    ].join(",");

    const shown = (el) => {
      if (!el || el.closest(SKIP)) return false;
      if (el.getClientRects().length === 0) return false;
      const style = getComputedStyle(el);
      return style.visibility !== "hidden" && style.display !== "none";
    };

    const describe = (el) => {
      if (!el) return "(none)";
      const tag = el.tagName.toLowerCase();
      const id = el.id ? `#${el.id}` : "";
      const cls = el.classList.length ? `.${[...el.classList].slice(0, 3).join(".")}` : "";
      return `${tag}${id}${cls}`;
    };

    // A glyph-only label ("×", "▸") is not something a screen reader can
    // announce, so contents only name an element when they carry a word.
    const hasWords = (text) => /[\p{L}\p{N}]/u.test(text);

    // ARIA gives `dialog`/`alertdialog` no name from contents, and a form
    // control is named by its label rather than by its own text, so neither
    // may be satisfied by the text inside it.
    const namedByContent = (el) => {
      const tag = el.tagName.toLowerCase();
      if (tag === "input" || tag === "select" || tag === "textarea") return false;
      const role = el.getAttribute("role");
      return role !== "dialog" && role !== "alertdialog" && role !== "textbox"
        && role !== "combobox" && role !== "listbox" && role !== "searchbox";
    };

    // Accessible name, computed the way a user of a screen reader would hear
    // it for the cases this app uses: aria-labelledby, aria-label, a native
    // label, contents (only where contents name the element), title, then a
    // nested image's alt text.
    const nameOf = (el) => {
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const text = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent ?? "")
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        if (text) return text;
      }
      const aria = el.getAttribute("aria-label")?.trim();
      if (aria) return aria;
      // A native <label>, wrapping or via for=, names its form control. The
      // duplicate-session dialog puts its checkbox inside the label.
      const labels = el.labels ? [...el.labels] : [];
      if (labels.length) {
        const labelText = labels
          .map((label) => label.textContent ?? "")
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        if (labelText) return labelText;
      }
      const text = namedByContent(el) ? (el.textContent ?? "").replace(/\s+/g, " ").trim() : "";
      if (text && hasWords(text)) return text;
      const title = el.getAttribute("title")?.trim();
      if (title) return title;
      // HTML-AAM's last fallback for a text field: the placeholder. The replay
      // dialog's command textarea is named this way.
      const placeholder = el.getAttribute("placeholder")?.trim();
      if (placeholder) return placeholder;
      const image = el.querySelector("img[alt]");
      if (image?.alt?.trim()) return image.alt.trim();
      return "";
    };

    // ARIA 1.2 gives `dialog` and `alertdialog` an author-only name source, so
    // a heading inside the panel does not name it: only aria-labelledby or
    // aria-label will do.
    const authorName = (el) => {
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const text = labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent ?? "")
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        if (text) return text;
      }
      return el.getAttribute("aria-label")?.trim() ?? "";
    };

    // Every focus indicator this app uses: an outline, a box-shadow, or a
    // pseudo-element that draws the ring.
    // `documentFocused` travels with every reading because Blink only matches
    // `:focus-visible` while the app window is the OS foreground window: a
    // reading taken after another window took focus shows no ring even though
    // the stylesheet draws one, and the flag is what tells those apart.
    const focusStyle = (el) => {
      if (!el) {
        return {
          outlineStyle: "none",
          outlineWidth: "0px",
          outlineColor: "transparent",
          boxShadow: "none",
          pseudoShadow: "none",
          documentFocused: document.hasFocus(),
        };
      }
      const style = getComputedStyle(el);
      // The two pseudo-element shadow lists are joined with a comma so they
      // stay separate layers; "none" is dropped so it cannot mask a real ring.
      const pseudoShadow = ["::before", "::after"]
        .map((pseudo) => getComputedStyle(el, pseudo).boxShadow)
        .filter((shadow) => shadow !== "none")
        .join(", ") || "none";
      return {
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineColor: style.outlineColor,
        boxShadow: style.boxShadow,
        pseudoShadow,
        documentFocused: document.hasFocus(),
      };
    };

    // Roving-group candidates. A collapsed nav section keeps its rows laid
    // out (so they still have client rects) but visibility:hidden, and such a
    // row cannot take focus, so it is not a tab stop.
    const groupItems = (root, selector) => {
      if (!root) return [];
      return [...root.querySelectorAll(selector)].filter((el) => (
        el.getClientRects().length > 0
        && getComputedStyle(el).visibility === "visible"
        && !el.disabled
      ));
    };

    // A position: fixed box escapes ordinary ancestor clipping: only an
    // ancestor that establishes its containing block can clip it. The nav's
    // context menu is position: fixed but rendered inside .app-nav, which now
    // scrolls horizontally (ADR 024), so its items must not be measured
    // against the panel's edge.
    const fixedContainingBlock = (style) =>
      style.transform !== "none"
      || style.filter !== "none"
      || (style.backdropFilter || "none") !== "none"
      || style.perspective !== "none"
      || /\b(paint|layout|strict|content)\b/.test(style.contain)
      || /transform|filter|perspective/.test(style.willChange);

    window.__comndSmoke = {
      describe,
      nameOf,
      authorName,
      shown,
      focusStyle,
      groupItems,
      /** The last keydown the page saw, for failure messages. */
      lastKey() {
        return window.__comndSmokeLastKey ?? null;
      },
      active() {
        const el = document.activeElement;
        return {
          tag: el?.tagName?.toLowerCase() ?? null,
          id: el?.id ?? "",
          cls: typeof el?.className === "string" ? el.className : "",
          name: el ? nameOf(el) : "",
          helperTextarea: !!el?.classList?.contains("xterm-helper-textarea"),
          terminalFocusWithin: !!document.querySelector(".tv-terminal:focus-within"),
        };
      },
      /** Visible tab stops and click targets with no accessible name. */
      unnamed(scope) {
        const root = document.querySelector(scope);
        if (!root) return [`${scope} is missing`];
        const out = [];
        for (const el of root.querySelectorAll(INTERACTIVE)) {
          if (!shown(el) || el.disabled) continue;
          if (el.getAttribute("tabindex") === "-1") continue;
          if (nameOf(el)) continue;
          out.push(describe(el));
        }
        for (const el of root.querySelectorAll("[role]")) {
          if (!shown(el)) continue;
          const role = el.getAttribute("role");
          if (CONTAINER_ROLES.has(role)) continue;
          if (nameOf(el)) continue;
          out.push(`${describe(el)}[role=${role}]`);
        }
        return [...new Set(out)];
      },
      /**
       * Controls whose box escapes an ancestor that clips it. Scroll
       * containers are not clipping bugs, so only overflow hidden/clip counts.
       */
      clipped(scope) {
        const root = document.querySelector(scope);
        if (!root) return [`${scope} is missing`];
        const out = [];
        for (const el of root.querySelectorAll(INTERACTIVE)) {
          if (!shown(el)) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width < 2 || rect.height < 2) continue;
          const fixed = getComputedStyle(el).position === "fixed";
          for (let parent = el.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            if (fixed && !fixedContainingBlock(style)) continue;
            const clipX = style.overflowX === "hidden" || style.overflowX === "clip";
            const clipY = style.overflowY === "hidden" || style.overflowY === "clip";
            if (clipX || clipY) {
              const box = parent.getBoundingClientRect();
              const horizontal = clipX && (rect.left < box.left - 1 || rect.right > box.right + 1);
              const vertical = clipY && (rect.top < box.top - 1 || rect.bottom > box.bottom + 1);
              if (horizontal || vertical) {
                out.push(`${describe(el)} clipped by ${describe(parent)}`);
                break;
              }
            }
          }
        }
        return [...new Set(out)];
      },
      /** Pairs of visible controls whose boxes overlap each other. */
      overlaps(scope) {
        const root = document.querySelector(scope);
        if (!root) return [`${scope} is missing`];
        // A control that runs past an ancestor's edge is painted only up to
        // that edge. The nav rows are as wide as their text and scroll inside
        // .app-nav, so their raw boxes pass under the panel's resizer handle
        // legitimately; comparing raw rects would call that an overlap the user
        // can never see.
        const seenRect = (el) => {
          let rect = el.getBoundingClientRect();
          const fixed = getComputedStyle(el).position === "fixed";
          for (let parent = el.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            if (fixed && !fixedContainingBlock(style)) continue;
            if (style.overflowX === "visible" && style.overflowY === "visible") continue;
            const box = parent.getBoundingClientRect();
            const left = Math.max(rect.left, box.left);
            const top = Math.max(rect.top, box.top);
            const right = Math.min(rect.right, box.right);
            const bottom = Math.min(rect.bottom, box.bottom);
            rect = { left, top, right, bottom, width: right - left, height: bottom - top };
            if (rect.width <= 0 || rect.height <= 0) return rect;
          }
          return rect;
        };
        const boxes = [...root.querySelectorAll(INTERACTIVE)]
          .filter(shown)
          .map((el) => ({ el, rect: seenRect(el) }))
          .filter(({ rect }) => rect.width > 2 && rect.height > 2);
        const out = [];
        for (let i = 0; i < boxes.length; i += 1) {
          for (let j = i + 1; j < boxes.length; j += 1) {
            const a = boxes[i];
            const b = boxes[j];
            // A control inside another control is nesting, not an overlap.
            if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
            const width = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
            const height = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
            if (width > 4 && height > 4) {
              out.push(`${describe(a.el)} overlaps ${describe(b.el)}`);
            }
          }
        }
        return out;
      },
    };
    // The driver's modifier reporting is not reliable on every platform, so
    // keep the last key event for failure messages.
    window.__comndSmokeLastKey = null;
    document.addEventListener("keydown", (event) => {
      window.__comndSmokeLastKey = { key: event.key, shiftKey: event.shiftKey };
    }, true);
  });
}

/**
 * Focus targets where the app deliberately handles Tab itself, so a real Tab
 * press changes app state instead of moving focus: the global search input
 * toggles its Hosts/Commands mode (07-keyboard-shortcuts.md) and the terminal
 * forwards Tab to the remote device (context-sensitive Tab). Neither has a
 * keyboard route onwards — Escape in the search box blurs to the body, which
 * restarts the order rather than continuing it — so the walk records the stop
 * reached by a real Tab press and then steps over it programmatically.
 */
const TAB_INTERCEPTORS = [".title-bar-search-input", ".xterm-helper-textarea"];

/**
 * Walk the tab order, collecting focus state. Starts from the top of the
 * document unless `reset` is false, which continues from the current focus.
 */
async function tabWalk(browser, max = 20, { reset = true } = {}) {
  await installSmokeHelpers(browser);
  // Focus only shows :focus-visible after a keyboard interaction, so park
  // focus on the body and reach every stop with a real Tab press.
  if (reset) {
    await browser.execute(() => {
      const active = document.activeElement;
      if (active && active !== document.body) active.blur();
      document.body.setAttribute("tabindex", "-1");
      document.body.focus();
      document.body.removeAttribute("tabindex");
      window.__comndSmokeStopSeq = 0;
      for (const tagged of document.querySelectorAll("[data-comnd-stop]")) {
        tagged.removeAttribute("data-comnd-stop");
      }
    });
  }
  const stops = [];
  let tabInterceptors = 0;
  const readStop = () => browser.execute(() => {
    const el = document.activeElement;
    // Tag the stop so its unfocused style can be read after the walk.
    if (el && el !== document.body && !el.hasAttribute("data-comnd-stop")) {
      const seq = (window.__comndSmokeStopSeq ?? 0) + 1;
      window.__comndSmokeStopSeq = seq;
      el.setAttribute("data-comnd-stop", String(seq));
    }
    return {
      ...window.__comndSmoke.active(),
      ...window.__comndSmoke.focusStyle(el),
      styleKey: el?.getAttribute?.("data-comnd-stop") ?? "",
    };
  });
  for (let index = 0; index < max; index += 1) {
    await browser.keys("\uE004");
    const state = await readWithRingRetry(browser, readStop, {
      isStop: (stop) => !!stop.tag && stop.tag !== "body",
      styleOf: (stop) => stop,
    });
    if (!state.tag || state.tag === "body") break;
    stops.push(state);
    const intercepted = await browser.execute((selectors) => selectors.some(
      (selector) => document.activeElement?.matches(selector),
    ), TAB_INTERCEPTORS);
    if (intercepted) {
      tabInterceptors += 1;
      await browser.execute(() => {
        const order = [...document.querySelectorAll(
          "a[href],area[href],button,input,select,textarea,summary,iframe,"
          + "[contenteditable='true'],[tabindex]",
        )].filter((element) => !element.closest(".xterm")
          && element.tabIndex >= 0
          && !element.disabled
          && element.getClientRects().length > 0);
        const active = document.activeElement;
        const index = order.indexOf(active);
        if (index >= 0) {
          order[index + 1]?.focus();
          return;
        }
        // The interceptor is not itself a candidate (xterm's helper textarea),
        // so continue with the first candidate that follows it in the document.
        order.find((element) => (
          active.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING
        ))?.focus();
      });
    }
    // The tab order wrapped back to the first stop.
    if (stops.length > 2
      && stops[0].tag === state.tag
      && stops[0].id === state.id
      && stops[0].cls === state.cls) break;
  }
  // Read the same stops while they are NOT focused, so an indicator that is
  // always drawn (the inset border on a settings toggle, say) cannot pass for
  // one that appears on focus. Focus is handed back afterwards so a caller
  // that continues the walk with `reset: false` carries on from here.
  const resting = await browser.execute(() => {
    const last = document.activeElement;
    if (last && last !== document.body) last.blur();
    document.body.setAttribute("tabindex", "-1");
    document.body.focus();
    document.body.removeAttribute("tabindex");
    const out = {};
    for (const el of document.querySelectorAll("[data-comnd-stop]")) {
      out[el.getAttribute("data-comnd-stop")] = window.__comndSmoke.focusStyle(el);
      el.removeAttribute("data-comnd-stop");
    }
    if (last && last !== document.body && last.isConnected) last.focus();
    return out;
  });
  for (const stop of stops) stop.resting = resting[stop.styleKey] ?? null;
  return { stops, tabInterceptors };
}

/** Collect the next `count` focus stops from wherever focus is now. */
async function tabFrom(browser, count) {
  return (await tabWalk(browser, count, { reset: false })).stops;
}

function stopLabel(stop) {
  const id = stop.id ? `#${stop.id}` : "";
  const cls = stop.cls ? `.${String(stop.cls).split(" ")[0]}` : "";
  return `${stop.tag}${id}${cls}${stop.name ? ` (${JSON.stringify(stop.name)})` : ""}`;
}

function assertNamed(stop, label) {
  assert(stop.name.length > 0, `${label}: ${stopLabel(stop)} is a tab stop with no accessible name`);
}

/**
 * Alpha channel of a computed CSS colour. A ring that is painted but fully
 * transparent is not seen, so it must not satisfy the focus check.
 */
function colorAlpha(color) {
  const value = String(color ?? "").trim().toLowerCase();
  if (!value || value === "none" || value === "transparent") return 0;
  const rgb = /^rgba?\(([^)]+)\)$/.exec(value);
  if (rgb) {
    const parts = rgb[1].split(/[,/]/).map((part) => part.trim()).filter(Boolean);
    return parts.length >= 4 ? parseFloat(parts[3]) : 1;
  }
  const modern = /^color\(([^)]+)\)$/.exec(value);
  if (modern) {
    const parts = modern[1].split(/[\s/]+/).filter(Boolean);
    return parts.length >= 4 ? parseFloat(parts[3]) : 1;
  }
  // Named colours, hex and currentcolor all paint.
  return 1;
}

/** True when a box-shadow list paints at least one layer in a visible colour. */
function shadowVisible(value) {
  const text = String(value ?? "").trim();
  if (!text || text.toLowerCase() === "none") return false;
  const layers = text
    .split(/,(?![^(]*\))/)
    .map((layer) => layer.trim())
    .filter((layer) => layer && layer.toLowerCase() !== "none");
  return layers.some((layer) => {
    const color = layer.match(/rgba?\([^)]*\)|color\([^)]*\)|#[0-9a-f]{3,8}|\btransparent\b/i);
    // A layer with no colour token uses currentColor, which paints.
    return color ? colorAlpha(color[0]) > 0 : true;
  });
}

/** True when a reading paints a focus ring of its own. */
function ringPainted(style) {
  return (style.outlineStyle !== "none"
      && parseFloat(style.outlineWidth) > 0
      && colorAlpha(style.outlineColor) > 0)
    || shadowVisible(style.boxShadow)
    || shadowVisible(style.pseudoShadow);
}

/**
 * Read the focused element, and when the reading shows no focus ring at all,
 * press Shift and read the same element once more.
 *
 * Blink stops matching `:focus-visible` for the focused element while the app
 * window is not the OS foreground window, so a reading taken in that moment
 * reports no ring on a stop whose stylesheet draws one. Shift is a key press
 * that types nothing and restores keyboard modality, and it does not move
 * focus, so the second reading covers the same stop. A ring that is genuinely
 * absent — the `focus` mutation — is absent from both readings, and the
 * failure message then says the re-read did not recover it.
 */
async function readWithRingRetry(browser, read, { isStop, styleOf }) {
  const first = await read();
  if (!first || !isStop(first) || ringPainted(styleOf(first))) return first;
  await browser.keys("\uE008");
  const again = await read();
  if (again && (again.styleKey ?? "") === (first.styleKey ?? "")
    && ringPainted(styleOf(again))) return again;
  return { ...first, ringRetry: "still absent on the Shift re-read" };
}

function assertFocusVisible(stop, label) {
  const resting = stop.resting;
  // A visible indicator is not enough on its own: it has to differ from the
  // unfocused style, or a permanently drawn border or shadow would pass.
  const changed = !!resting
    && (stop.outlineStyle !== resting.outlineStyle
      || stop.outlineWidth !== resting.outlineWidth
      || stop.outlineColor !== resting.outlineColor
      || stop.boxShadow !== resting.boxShadow
      || stop.pseudoShadow !== resting.pseudoShadow);
  assert(
    ringPainted(stop) && changed,
    `${label}: ${stopLabel(stop)} has no visible focus indicator `
    + `(outline ${stop.outlineStyle} ${stop.outlineWidth} ${stop.outlineColor}, `
    + `box-shadow ${stop.boxShadow}, pseudo ${stop.pseudoShadow}; `
    + `unfocused outline ${resting?.outlineStyle ?? "?"} ${resting?.outlineWidth ?? "?"} `
    + `${resting?.outlineColor ?? "?"}, box-shadow ${resting?.boxShadow ?? "?"}, `
    + `pseudo ${resting?.pseudoShadow ?? "?"}; `
    + `document focused ${stop.documentFocused ?? "?"}, `
    + `unfocused document focused ${resting?.documentFocused ?? "?"})`
    + (stop.ringRetry ? `; Shift re-read: ${stop.ringRetry}` : ""),
  );
}

/**
 * Assert that a specific element can take focus, is named, and draws a focus
 * ring. Used for a stop the keyboard walk cannot record: when the walk steps
 * over a Tab interceptor it focuses the next candidate itself, so the element
 * that jump lands on is never the one a Tab press is observed on. This proves
 * the element is focusable and how it looks while focused, not that Tab
 * reaches it.
 */
async function assertScriptFocusStop(browser, selector, label) {
  const probeOnce = () => browser.execute((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    if (document.activeElement === el) el.blur();
    const resting = window.__comndSmoke.focusStyle(el);
    el.focus();
    return {
      took: document.activeElement === el,
      tabIndex: el.tabIndex,
      resting,
      active: window.__comndSmoke.active(),
      focused: window.__comndSmoke.focusStyle(document.activeElement),
    };
  }, selector);
  const probe = await readWithRingRetry(browser, probeOnce, {
    isStop: (state) => state?.took,
    styleOf: (state) => state.focused,
  });
  assert(probe, `${label}: ${selector} is not in the document`);
  assert(probe.took, `${label}: ${selector} cannot take focus (tabIndex ${probe.tabIndex})`);
  const stop = {
    ...probe.active,
    ...probe.focused,
    resting: probe.resting,
    ringRetry: probe.ringRetry,
  };
  assertNamed(stop, label);
  assertFocusVisible(stop, label);
  await browser.execute((sel) => document.querySelector(sel)?.blur(), selector);
  return stop;
}

/**
 * Roving tabindex groups (the nav panel and the settings icon nav) keep one
 * Tab stop and move between their items with arrow keys, so a Tab walk alone
 * would only ever reach the stop it started on. Entry focus is set
 * programmatically to that single stop — the caller has already seen the walk
 * record it — and every move after that is a real key press. After each move
 * exactly one item may be a tab stop, and it must be the focused one.
 */
async function assertRovingGroup(browser, { group, item, label }) {
  await installSmokeHelpers(browser);
  const state = () => browser.execute(({ groupSel, itemSel }) => {
    const root = document.querySelector(groupSel);
    if (!root) return null;
    const items = window.__comndSmoke.groupItems(root, itemSel);
    const active = document.activeElement;
    return {
      count: items.length,
      index: items.indexOf(active),
      tabStops: items.filter((el) => el.tabIndex === 0).length,
      stops: items.filter((el) => el.tabIndex === 0)
        .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(" ")[0]}`
          + `[${JSON.stringify((el.textContent ?? "").trim().slice(0, 18))}]`),
      focus: active ? window.__comndSmoke.focusStyle(active) : null,
      name: active ? window.__comndSmoke.nameOf(active) : "",
    };
  }, { groupSel: group, itemSel: item });

  const count = await browser.execute(({ groupSel, itemSel }) => {
    const root = document.querySelector(groupSel);
    if (!root) return 0;
    const items = window.__comndSmoke.groupItems(root, itemSel);
    (items.find((el) => el.tabIndex === 0) ?? items[0])?.focus();
    return items.length;
  }, { groupSel: group, itemSel: item });
  assert(count >= 2, `${label}: ${group} needs at least two items, saw ${count}`);

  const start = await state();
  assert.equal(start.index >= 0, true, `${label}: the roving stop in ${group} did not take focus`);
  assert.equal(start.tabStops, 1, `${label}: ${group} must expose exactly one Tab stop, saw ${start.tabStops} (${start.stops.join(", ")})`);
  // The nav panel clamps at either end, so step away from the end it started on.
  const forward = start.index < start.count - 1;
  const step = forward ? "\uE015" : "\uE013";
  const back = forward ? "\uE013" : "\uE015";

  await browser.keys(step);
  const moved = await state();
  assert.equal(
    moved.index,
    start.index + (forward ? 1 : -1),
    `${label}: ${forward ? "ArrowDown" : "ArrowUp"} did not move focus one item in ${group}`,
  );
  assert.equal(moved.tabStops, 1, `${label}: ${group} left more than one Tab stop after an arrow move`);
  assert(moved.name.length > 0, `${label}: the ${group} item reached by arrow key has no accessible name`);

  await browser.keys(back);
  const returned = await state();
  assert.equal(returned.index, start.index, `${label}: the reverse arrow did not return to the original item`);
  assert.equal(returned.tabStops, 1, `${label}: ${group} left more than one Tab stop after the reverse arrow`);

  // The item that was moved to is unfocused again, so its resting style can be
  // read and compared with the style it had while focused.
  const resting = await browser.execute(({ groupSel, itemSel, index }) => {
    const root = document.querySelector(groupSel);
    if (!root) return null;
    const items = window.__comndSmoke.groupItems(root, itemSel);
    return items[index] ? window.__comndSmoke.focusStyle(items[index]) : null;
  }, { groupSel: group, itemSel: item, index: moved.index });
  assertFocusVisible({ ...moved.focus, resting }, `${label}: arrow move`);
}

function assertNamedControls(violations, label) {
  assert(
    violations.length === 0,
    `${label}: ${violations.length} control(s) has no accessible name: ${violations.join(", ")}`,
  );
}

function assertNothingClipped(violations, label) {
  assert(violations.length === 0, `${label}: ${violations.join(", ")}`);
}

/**
 * Tab and Shift+Tab must never leave the open modal panel: the walk has to
 * visit every focusable control exactly once, wrap at both ends, keep a
 * visible focus indicator on each stop, and the dialog itself must be named.
 */
async function assertModalTrap(browser, panelSelector, label, { expectedControls } = {}) {
  await installSmokeHelpers(browser);
  const inspect = (selector) => browser.execute((sel) => {
    const panel = document.querySelector(sel);
    const el = document.activeElement;
    if (el && panel && panel.contains(el) && !el.hasAttribute("data-comnd-stop")) {
      const seq = (window.__comndSmokeStopSeq ?? 0) + 1;
      window.__comndSmokeStopSeq = seq;
      el.setAttribute("data-comnd-stop", String(seq));
    }
    return {
      inside: !!panel && panel.contains(el),
      active: window.__comndSmoke.active(),
      name: panel ? window.__comndSmoke.authorName(panel) : "",
      focus: window.__comndSmoke.focusStyle(el),
      styleKey: el?.getAttribute?.("data-comnd-stop") ?? "",
      lastKey: window.__comndSmoke.lastKey(),
      // The controls the trap itself can wrap to, counted the same way.
      focusableCount: panel
        ? [...panel.querySelectorAll(
          "a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),"
          + "textarea:not([disabled]),[tabindex]:not([tabindex='-1'])",
        )].filter((element) => {
          // A radio group is a single tab stop: its checked button, else its first.
          if (element.type === "radio" && element.name) {
            const group = [...panel.querySelectorAll(
              `input[type="radio"][name="${CSS.escape(element.name)}"]`,
            )];
            if ((group.find((radio) => radio.checked) ?? group[0]) !== element) return false;
          }
          return !element.hasAttribute("disabled")
            && element.tabIndex >= 0
            && !element.hidden
            && !element.closest(".auth-conditional-hidden")
            && element.getClientRects().length > 0;
        }).length
        : 0,
    };
  }, selector);

  const describeActive = (active) => `${active.tag}${active.id ? `#${active.id}` : ""}`
    + `${active.cls ? `.${active.cls.trim().split(/\s+/).slice(0, 3).join(".")}` : ""}`;
  // A driver does not always report the modifier it acted with, so a trapped
  // escape and a driver quirk look alike; the key state goes in the message.
  const keyHint = (lastKey) => (lastKey
    ? ` (last keydown ${JSON.stringify(lastKey.key)}, shiftKey ${lastKey.shiftKey})`
    : "");

  const forward = [];
  for (let step = 0; step < 12; step += 1) {
    await browser.keys("\uE004");
    const state = await readWithRingRetry(browser, () => inspect(panelSelector), {
      isStop: (stop) => stop.inside,
      styleOf: (stop) => stop.focus,
    });
    assert(
      state.inside,
      `${label}: Tab moved focus out of the dialog to ${describeActive(state.active)}`
      + keyHint(state.lastKey),
    );
    forward.push(state);
    if (forward.length > 1 && forward[0].styleKey === state.styleKey) break;
  }

  const wrapped = forward.length > 1 && forward[0].styleKey === forward.at(-1).styleKey;
  const cycle = wrapped ? forward.slice(0, -1) : forward;
  assert(
    wrapped,
    `${label}: 12 Tab presses did not return focus to ${describeActive(forward[0].active)}, `
    + `so the forward wrap is unproven (stops: ${JSON.stringify(cycle.map((s) => describeActive(s.active)))})`,
  );
  assert(
    cycle.length === forward[0].focusableCount,
    `${label}: the trap cycled through ${cycle.length} control(s) but the dialog exposes `
    + `${forward[0].focusableCount}, so a control is unreachable or repeated `
    + `(stops: ${JSON.stringify(cycle.map((s) => describeActive(s.active)))})`,
  );
  if (expectedControls) {
    // Class order in the markup is not the point, so compare sorted tokens.
    const sortClasses = (description) => {
      const [tagAndId, ...classes] = description.split(".");
      return [tagAndId, ...classes.sort()].join(".");
    };
    const seen = cycle.map((state) => sortClasses(describeActive(state.active))).sort();
    assert.deepEqual(
      seen,
      expectedControls.map(sortClasses).sort(),
      `${label}: the dialog's tab stops are not the expected set`,
    );
  }
  for (const state of cycle) {
    assert(
      state.active.name.length > 0,
      `${label}: ${describeActive(state.active)} is a tab stop inside the dialog `
      + `with no accessible name`,
    );
  }

  // A full backwards cycle from the first control has to land back on it,
  // visiting only controls the forward walk saw.
  const cycleKeys = new Set(cycle.map((state) => state.styleKey));
  for (let step = 0; step < cycle.length; step += 1) {
    await browser.keys(["\uE008", "\uE004", "\uE000"]);
    const state = await inspect(panelSelector);
    assert(
      state.inside,
      `${label}: Shift+Tab moved focus out of the dialog to ${describeActive(state.active)}`
      + keyHint(state.lastKey),
    );
    assert(
      cycleKeys.has(state.styleKey),
      `${label}: Shift+Tab reached ${describeActive(state.active)}, which the forward walk `
      + `never visited`,
    );
  }
  const backAtStart = await inspect(panelSelector);
  assert(
    backAtStart.styleKey === cycle[0].styleKey,
    `${label}: ${cycle.length} Shift+Tab presses from ${describeActive(cycle[0].active)} ended on `
    + `${describeActive(backAtStart.active)}, so the backwards wrap is broken`,
  );

  // Read the stops again while nothing is focused, so a permanently drawn
  // border or shadow cannot pass for a focus indicator.
  const resting = await browser.execute((sel) => {
    const panel = document.querySelector(sel);
    if (!panel) return {};
    const restore = panel.getAttribute("tabindex");
    panel.setAttribute("tabindex", "-1");
    panel.focus();
    const out = {};
    for (const el of panel.querySelectorAll("[data-comnd-stop]")) {
      out[el.getAttribute("data-comnd-stop")] = window.__comndSmoke.focusStyle(el);
      el.removeAttribute("data-comnd-stop");
    }
    if (restore === null) panel.removeAttribute("tabindex");
    else panel.setAttribute("tabindex", restore);
    return out;
  }, panelSelector);
  for (const state of cycle) {
    assertFocusVisible({
      ...state.active,
      ...state.focus,
      resting: resting[state.styleKey] ?? null,
      ringRetry: state.ringRetry,
    }, label);
  }

  const named = await inspect(panelSelector);
  assert(
    named.name.length > 0,
    `${label}: the dialog panel has no author-provided name `
    + `(neither aria-labelledby nor aria-label)`,
  );
  return cycle.map((state) => state.active.name);
}

/** Escape through a real W3C key action: the modal shell listens on window capture. */
async function pressEscape(browser) {
  await browser.action("key").down("\uE00C").up("\uE00C").perform();
}

/** The PTY sizes the mock SSH host was asked for, oldest first. */
async function lastPtySizes(browser) {
  return Array.from(await invoke(browser, "test_smoke_pty_sizes"));
}

/**
 * The app's own view of its windows, from Rust. A window handle list cannot say
 * which window is which — the panel loads the same `index.html`, so both report
 * the same title and URL — while this reports the label, the physical rectangle
 * and visibility.
 */
async function panelWindows(browser) {
  return invoke(browser, "test_panel_windows");
}

/**
 * The one panel window, asserted single and visible.
 *
 * The WebDriver handle list shows a window as soon as it is *created*, while
 * `panel_open` builds it hidden and shows it only once its geometry is applied,
 * so the panel can still be invisible when this is first asked. Poll rather than
 * read once — the same race would otherwise fail a whole run at random.
 */
async function singlePanelWindow(browser, behavior) {
  const deadline = Date.now() + WAIT_MS;
  let windows = await panelWindows(browser);
  for (;;) {
    const panels = windows.filter((entry) => entry.label === "panel");
    if (panels.length === 1 && panels[0].visible) return panels[0];
    if (Date.now() > deadline) break;
    await pause(100);
    windows = await panelWindows(browser);
  }
  const labels = windows.map((entry) => entry.label).join(", ");
  const panels = windows.filter((entry) => entry.label === "panel");
  assert.equal(
    panels.length,
    1,
    `${behavior}: expected exactly one panel window, found ${panels.length} (windows: ${labels})`,
  );
  assert(
    panels[0].visible,
    `${behavior}: the panel window exists but is not visible (windows: ${labels})`,
  );
  return panels[0];
}

/**
 * Poll until the one visible panel window reports the requested rectangle.
 *
 * `set_size`/`set_position` are requests to the window manager: `inner_size()`
 * keeps reporting the old rectangle until the configure event arrives, so a
 * single read races the resize (main run 45067717205 read the 420 px default
 * width where 560 had just been requested).
 */
async function waitForPanelGeometry(browser, expected, behavior, keys = ["width", "height"]) {
  const deadline = Date.now() + WAIT_MS;
  let panel = await singlePanelWindow(browser, behavior);
  for (;;) {
    if (keys.every((key) => Math.abs(panel[key] - expected[key]) <= 2)) return panel;
    if (Date.now() > deadline) {
      const live = keys.map((key) => `${key} ${panel[key]}`).join(", ");
      const want = keys.map((key) => `${key} ${expected[key]}`).join(", ");
      throw new Error(
        `${behavior}: the panel window never took the requested rectangle `
          + `(live ${live}, expected ${want})`,
      );
    }
    await pause(100);
    panel = await singlePanelWindow(browser, behavior);
  }
}

/**
 * Ctrl+Shift+B, the panel's tri-state shortcut (open / undock / dock).
 *
 * The terminal and the panel window both bind it, so it reaches the right
 * handler whichever of the two windows takes the chord. Focus goes to the
 * terminal's helper textarea first when this window has one, so the keystroke
 * travels the terminal's real key path rather than a synthetic event.
 */
async function panelShortcut(browser) {
  await browser.execute(() => document.querySelector(".xterm-helper-textarea")?.focus());
  await browser.keys(["\uE009", "\uE008", "b", "\uE000"]);
}

/**
 * Issue #176: quit while undocked, relaunch, and the panel must stay closed —
 * no docked panel and no panel window — while one keyboard open puts it back in
 * its own window at the geometry the user left it at.
 *
 * Two app processes against one data directory is the only honest proof: an
 * in-process reload keeps the config cache and the window alive. The first
 * launch reports what it persisted into `saved`, so the second asserts against
 * the stored value, not against the rectangle the scenario asked for.
 */
function panelUndockRelaunchScenario() {
  let saved = null;
  return {
    name: "panel-undock-relaunch",
    phases: [
      async (browser, dataDir) => {
        await installSmokeHelpers(browser);
        await launchAndConnect(browser, dataDir);

        await panelShortcut(browser);
        await waitFor(browser, () => {
          const panel = document.querySelector("#tv-sidebar");
          return !!panel && panel.getClientRects().length > 0
            && !panel.classList.contains("hidden");
        }, "Panel relaunch: the shortcut did not open the panel");
        await panelShortcut(browser);
        await waitForWindowCount(browser, 2,
          "Panel relaunch: undocking did not put the panel in its own window");
        await singlePanelWindow(browser, "Panel relaunch");

        // Park the panel at a known on-screen rectangle, so the restored
        // position is the user's rather than wherever the default landed.
        const main = (await panelWindows(browser)).find((entry) => entry.label === "main");
        assert(main, "Panel relaunch: the main window is missing from the window list");
        const requested = { x: main.x + 48, y: main.y + 48, width: 560, height: 460 };
        await invoke(browser, "test_panel_set_geometry", requested);
        const placed = await waitForPanelGeometry(
          browser, requested, "Panel relaunch (placed)", ["x", "y", "width", "height"],
        );
        for (const key of ["width", "height"]) {
          assert(
            Math.abs(placed[key] - requested[key]) <= 2,
            `Panel relaunch: the panel window did not take the requested ${key} `
              + `(${placed[key]}, expected ${requested[key]})`,
          );
        }
        // `test_panel_set_geometry` only moves the window; the production
        // Moved/Resized tracker is what saves. Waiting for the saved rectangle to
        // match the live one is the assertion that a real drag would also
        // survive, rather than the debug command writing the value itself.
        const persisted = async () => {
          const config = await invoke(browser, "panel_get_state");
          return config.window;
        };
        let stored = null;
        try {
          await browser.waitUntil(async () => {
            stored = await persisted();
            return !!stored
              && ["x", "y", "width", "height"]
                .every((key) => Math.abs(stored[key] - placed[key]) <= 2);
          }, {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "Panel relaunch: the production geometry tracker never saved the live rectangle",
          });
        } catch (error) {
          throw new Error(
            `${error.message} (saved ${JSON.stringify(stored)}, live ${JSON.stringify(placed)})`,
          );
        }
        const config = await invoke(browser, "panel_get_state");
        assert.equal(config.undocked, true,
          "Panel relaunch: the undocked home was not written to the config");
        saved = config.window;

        // Two closes racing while the debounce worker is paused inside a write.
        // The command moves the window twice, so the paused write holds a stale
        // rectangle: the close paths must save the live one, not that stale one.
        const raced = await invoke(browser, "test_panel_race_close");
        for (const key of ["x", "y", "width", "height"]) {
          assert(
            Math.abs(raced.saved[key] - raced.live[key]) <= 2,
            `Panel relaunch: a racing close saved ${key} ${raced.saved[key]}, `
              + `expected the live ${raced.live[key]}`,
          );
        }
        assert(
          Math.abs(raced.saved.x - raced.stale.x) > 20,
          `Panel relaunch: the paused stale write won `
            + `(saved x ${raced.saved.x}, stale x ${raced.stale.x})`,
        );
        await waitForNoWindow(browser, "panel",
          "Panel relaunch: the racing close left the panel window open");
        await waitForWindowCount(browser, 1,
          "Panel relaunch: the racing close left an extra window behind");
        // Assert the relaunch against what the close paths actually left behind.
        saved = (await invoke(browser, "panel_get_state")).window;
      },
      async (browser, dataDir) => {
        assert(saved, "Panel relaunch: the first launch never recorded the panel geometry");

        // Launch two: the app was quit undocked, so nothing may open the panel.
        const handles = await windowHandles(browser);
        assert.equal(
          handles.length,
          1,
          `Panel relaunch: launch opened ${handles.length} windows; the panel must never open itself`,
        );
        await waitFor(browser, () => {
          const panel = document.querySelector("#tv-sidebar");
          return !panel || panel.getClientRects().length === 0
            || panel.classList.contains("hidden");
        }, "Panel relaunch: the docked panel was open at launch");
        const config = await invoke(browser, "panel_get_state");
        assert.equal(config.undocked, true,
          "Panel relaunch: the undocked home was lost across the relaunch");

        await installSmokeHelpers(browser);
        await launchAndConnect(browser, dataDir);
        assert.equal((await windowHandles(browser)).length, 1,
          "Panel relaunch: connecting opened a panel window");

        // One keyboard open, and the panel is back undocked where it was left.
        await panelShortcut(browser);
        await waitForWindowCount(browser, 2,
          "Panel relaunch: opening the panel did not restore its window");
        const restored = await waitForPanelGeometry(
          browser, saved, "Panel relaunch (restored)", ["x", "y", "width", "height"],
        );
        for (const key of ["x", "y", "width", "height"]) {
          assert(
            Math.abs(restored[key] - saved[key]) <= 2,
            `Panel relaunch: the restored ${key} is ${restored[key]}, `
              + `expected ${saved[key]} (the saved geometry)`,
          );
        }
      },
    ],
  };
}

/** Proof that the app process handed the mutation to the frontend and it applied it. */
async function categoryActivation(browser, category) {
  let reported = null;
  try {
    reported = await invoke(browser, "test_smoke_mutation");
  } catch (error) {
    return `mutation activation unavailable: ${error.message}`;
  }
  const applied = await browser.execute(() => document.documentElement.dataset.smokeMutation ?? null);
  if (applied === category) return `mutation activation: ${category} applied`;
  return `mutation activation missing: the app process reports ${JSON.stringify(reported)} `
    + `but the frontend applied ${JSON.stringify(applied)}`;
}

async function createHost(browser, overrides = {}) {
  return invoke(browser, "save_host", {
    host: {
      id: "",
      display_name: "Smoke host",
      hostname: "127.0.0.1",
      port: 22,
      username: "smoke",
      credential: {
        type: "secret_ref",
        provider: "mock",
        reference: "smoke",
        label: "Smoke test secret",
      },
      platform: "linux-bash",
      highlight_profile: "none",
      tags: [],
      group_id: null,
      ...overrides,
    },
  });
}

/**
 * Start both in-process mocks and sync the one `device-tab` NetBox fixture,
 * whose primary IP is loopback so the SSH mock can accept the connection. Its
 * source defaults point at the SSH mock's ephemeral port and at the mock secret
 * provider, so the materialized host is a real NetBox-sourced host that a user
 * can open.
 */
async function installNetboxTabHost(browser) {
  const baseUrl = await invoke(browser, "test_netbox_server");
  const sshPort = await invoke(browser, "test_smoke_server", {
    rejectAuth: false,
    muteOutput: false,
  });
  await invoke(browser, "test_netbox_set_scenario", { scenario: "device-tab" });
  await invoke(browser, "netbox_save_config", {
    config: {
      enabled: true,
      show_empty_folders: false,
      base_url: baseUrl,
      filters: { status: null, sites: [], roles: [], tags: [] },
      platform_policy: "skip",
      platform_fallback: null,
      platform_overrides: {},
      default_username: "smoke",
      default_port: sshPort,
      default_credential: {
        type: "secret_ref",
        provider: "mock",
        reference: "smoke",
        label: "Smoke test secret",
      },
      allow_invalid_certs: false,
    },
    defaultPassword: null,
  });
  const report = await invoke(browser, "netbox_sync");
  assert.equal(
    report.fetched,
    1,
    `NetBox tab: expected one synced device, got ${JSON.stringify(report)}`,
  );
  await invoke(browser, "touch_host", { id: "netbox:201" });
  return { baseUrl, sshPort };
}

async function connectNetboxTabHost(browser) {
  const selector = `.hs-host-item[data-host-id="netbox:201"]`;
  await actOn(browser, selector);
  await actOn(browser, selector, { action: "dblclick" });
  await acceptHostKeyIfNeeded(browser);
  await waitForConnection(browser);
}

/**
 * Open the docked panel, prove the icon-only strip is keyboard reachable, named
 * and at the top right, then select the NetBox tab and assert the live summary.
 * Runs first in `keyboard-focus`, so `--mutation=focus` fails on this assertion
 * and proves it still catches a removed focus ring.
 */
async function assertNetboxDeviceTab(browser) {
  await browser.execute(() => document.querySelector(".tv-panel-btn")?.focus());
  await browser.keys("\uE007");
  await browser.waitUntil(
    async () => browser.execute(() => {
      const panel = document.querySelector("#tv-sidebar");
      return !!panel && panel.getClientRects().length > 0 && !panel.classList.contains("hidden");
    }),
    { timeout: WAIT_MS, interval: 100, timeoutMsg: "NetBox tab: the side panel did not open" },
  );

  const netboxTab = await browser.execute(() => {
    const tab = document.querySelector(".sb-toggle-netbox");
    return tab ? { hidden: tab.hidden, label: tab.getAttribute("aria-label") } : null;
  });
  assert(netboxTab && !netboxTab.hidden,
    "NetBox tab: a NetBox-sourced host did not expose the tab");
  assert.equal(netboxTab.label, "NetBox device details");

  for (const selector of [".sb-toggle-kb", ".sb-toggle-replay", ".sb-toggle-netbox"]) {
    await assertScriptFocusStop(browser, selector, "Keyboard focus: panel tabs");
  }

  const placement = await browser.execute(() => {
    const strip = document.querySelector(".sb-toggle");
    const content = document.querySelector(".sb-content");
    if (!strip || !content) return null;
    const s = strip.getBoundingClientRect();
    const c = content.getBoundingClientRect();
    const visible = [...strip.children].filter((element) => element.getClientRects().length > 0);
    const last = visible[visible.length - 1];
    if (!last) return null;
    return {
      contentRight: s.right - parseFloat(getComputedStyle(strip).paddingRight),
      lastRight: last.getBoundingClientRect().right,
      stripBottom: s.bottom,
      contentTop: c.top,
    };
  });
  assert(placement, "Keyboard focus: the panel tab strip was never rendered");
  assert(
    Math.abs(placement.lastRight - placement.contentRight) <= 1,
    `Keyboard focus: the icon tabs are not right-aligned in the panel `
      + `(last control ends at ${placement.lastRight}, strip content ends at ${placement.contentRight})`,
  );
  assert(
    placement.stripBottom <= placement.contentTop + 1,
    "Keyboard focus: the tab strip is not above the panel content",
  );

  await actOn(browser, ".sb-toggle-netbox");
  await browser.waitUntil(
    async () => browser.execute(() => {
      const name = document.querySelector(".nbd-name")?.textContent ?? "";
      return name === "tab-device" && document.querySelectorAll(".nbd-iface").length === 2;
    }),
    { timeout: WAIT_MS, interval: 100, timeoutMsg: "NetBox tab: the device summary did not render" },
  );

  const details = await browser.execute(() => ({
    text: document.querySelector(".sb-content")?.textContent ?? "",
    status: document.querySelector(".nbd-status")?.textContent ?? "",
    groups: [...document.querySelectorAll(".nbd-iface")].map((group) => ({
      name: group.querySelector(".nbd-iface-name")?.textContent ?? "",
      addresses: [...group.querySelectorAll(".nbd-address")].map((address) => ({
        text: (address.firstChild?.textContent ?? "").trim(),
        vrf: address.querySelector(".nbd-vrf")?.textContent ?? null,
      })),
    })),
  }));
  assert.equal(details.status, "Active");
  for (const expected of ["Cisco C9300-48P", "DC1 London", "Rack 1", "rack-1 · U12.5 · front"]) {
    assert(
      details.text.includes(expected),
      `NetBox tab: the summary is missing ${JSON.stringify(expected)}`,
    );
  }
  assert.deepEqual(
    details.groups.map((group) => group.name),
    ["GigabitEthernet1/0/1", "TenGigabitEthernet1/1/1"],
  );
  assert.deepEqual(
    details.groups[0].addresses.map((address) => address.text),
    ["10.0.0.10/24", "10.0.0.11/24"],
  );
  assert.deepEqual(details.groups[1].addresses, [
    { text: "2001:db8::10/64", vrf: "blue" },
  ]);
  assert(
    !details.text.includes("192.0.2.1/24"),
    "NetBox tab: a virtual-chassis sibling's address leaked into this device",
  );
}

async function openSettings(browser) {
  await actOn(browser, "#nav-settings");
  // Poll: `$(".settings-nav-item")` matches several rows, so strict mode fails.
  await browser.waitUntil(
    async () => browser.execute(() => !!document.querySelector(".settings-nav-item")),
    { timeout: WAIT_MS, interval: 100, timeoutMsg: "Settings: the settings screen did not open" },
  );
}

async function openSettingsItem(browser, itemId) {
  // The item's async load re-renders the whole nav, so the click must not hold
  // a handle taken before that render (issue #126).
  await actOn(browser, `.settings-nav-item[data-item-id="${itemId}"]`);
}

/** Resize the app window; the driver names this differently across versions. */
async function resizeWindow(browser, width, height) {
  if (typeof browser.setWindowRect === "function") {
    await browser.setWindowRect(0, 0, width, height);
  } else {
    await browser.setWindowSize(width, height);
  }
  // The resize reaches the page asynchronously, and a loaded xvfb runner can lag
  // it by seconds. Callers assert the new size immediately afterwards, so wait
  // for the page to report it rather than reading the old size and flaking.
  const deadline = Date.now() + WAIT_MS;
  let size = { width: 0, height: 0 };
  for (;;) {
    size = await browser.execute(() => ({ width: window.innerWidth, height: window.innerHeight }));
    if (size.width <= width + 40 && size.height <= height + 40) return;
    if (Date.now() > deadline) break;
    await pause(100);
  }
  throw new Error(
    `resizeWindow: the window never reached ${width}x${height} `
      + `(it reports ${size.width}x${size.height})`,
  );
}

/** Configure the NetBox source through the settings UI, as a user would. */
async function configureNetbox(browser) {
  const baseUrl = await invoke(browser, "test_netbox_server");
  await openSettings(browser);
  await openSettingsItem(browser, "netbox");
  // The pane's async load re-renders the whole screen, so this wait must not
  // hold a node handle across that render (issue #126).
  await browser.waitUntil(
    async () => browser.execute(() => !!document.querySelector("#netbox-enabled")),
    {
      timeout: WAIT_MS,
      interval: 100,
      timeoutMsg: "NetBox: the settings pane never rendered the enable switch",
    },
  );
  await actOn(browser, "#netbox-enabled");
  await browser.waitUntil(
    async () => (await invoke(browser, "netbox_get_config")).config.enabled === true,
    { timeout: WAIT_MS, interval: 200, timeoutMsg: "NetBox: the enable switch never persisted" },
  );
  await pause(200);
  await setInput(browser, "#netbox-url", baseUrl);
  await setInput(browser, "#netbox-token", "smoke-legacy-token");
  await actOn(browser, "#netbox-test-btn");
  await browser.waitUntil(async () => {
    const status = await browser.execute(() =>
      document.querySelector("#netbox-test-status")?.textContent?.trim() ?? "");
    return status.startsWith("Connected");
  }, { timeout: WAIT_MS, interval: 100, timeoutMsg: "NetBox: Test Connection never reported Connected" });
  await actOn(browser, "#netbox-token-save");
  await waitForToast(browser, /^Connection saved$/, "NetBox");
  await clearToasts(browser);
  return baseUrl;
}

async function syncNetbox(browser, pattern) {
  await clearToasts(browser);
  await actOn(browser, "#netbox-sync-btn");
  return waitForToast(browser, pattern, "NetBox");
}

async function createAndConnect(
  browser,
  dataDir,
  { rejectAuth = false, muteOutput = false, interactiveAuth = false, highlightProfile = "none" } = {},
) {
  const port = await invoke(browser, "test_smoke_server", { rejectAuth, muteOutput });
  const host = await invoke(browser, "save_host", {
    host: {
      id: "",
      display_name: "Smoke test host",
      hostname: "127.0.0.1",
      port,
      username: "smoke",
      credential: interactiveAuth
        ? { type: "password" }
        : {
            type: "secret_ref",
            provider: "mock",
            reference: "smoke",
            label: "Smoke test secret",
          },
      platform: "linux-bash",
      highlight_profile: highlightProfile,
      tags: [],
    },
  });
  assert(existsSync(path.join(dataDir, "hosts.json")), "Isolation: host data was not written under COMND_DATA_DIR");
  await invoke(browser, "touch_host", { id: host.id });
  await browser.refresh();

  const selector = `.hs-host-item[data-host-id="${host.id}"]`;
  // Selecting the row re-renders the list, so click through actOn rather than
  // holding a handle across that render.
  await actOn(browser, selector);
  await browser.waitUntil(
    async () => browser.execute(
      (sel) => document.querySelector(sel)?.getAttribute("aria-selected") === "true",
      selector,
    ),
    {
      timeout: 5_000,
      interval: 100,
      timeoutMsg: "Known smoke-test host was not selected",
    },
  );
  await actOn(browser, selector, { action: "dblclick" });
  await acceptHostKeyIfNeeded(browser);
  return host;
}

async function waitForConnection(browser) {
  await browser.waitUntil(async () => {
    const status = await browser.execute(() => [
      ...document.querySelectorAll(".session-tab"),
    ].map((tab) => tab.getAttribute("data-status")));
    return status.includes("connected");
  }, {
    timeout: 20_000,
    interval: 100,
    timeoutMsg: "SSH connection did not reach the connected state",
  });
  await waitForTerminal(browser, "user@host:~$");
}

/**
 * Wait for the *active* session to connect, accepting its host key. "Any
 * connected tab" would pass on a session left running in the background, so
 * this reads the tab that is marked active.
 */
async function waitForActiveConnection(browser, label) {
  await browser.waitUntil(async () =>
    browser.execute(() => {
      // The host-key confirmation is a document-level modal.
      const accept = [...document.querySelectorAll("button")]
        .find((button) => button.textContent?.trim() === "Accept and save");
      if (accept) {
        accept.click();
        return false;
      }
      return document.querySelector(".session-tab.active")
        ?.getAttribute("data-status") === "connected";
    }), {
    timeout: 20_000,
    interval: 100,
    timeoutMsg: `${label}: the active session did not reach the connected state`,
  });
}

async function waitForSessionCleanup(browser, label) {
  await browser.waitUntil(async () => browser.execute(() => {
    return !document.querySelector(".tv-terminal")
      && document.body.innerText.includes("0 sessions");
  }), {
    timeout: WAIT_MS,
    interval: 100,
    timeoutMsg: `${label}: terminal session was not removed`,
  });
}

async function waitForHostList(browser, label) {
  await browser.waitUntil(async () => (await inputState(browser))?.hostList === true, {
    timeout: WAIT_MS,
    interval: 100,
    timeoutMsg: `${label}: host list did not return after the disconnect`,
  });
}

async function launchAndConnect(browser, dataDir) {
  const host = await createAndConnect(browser, dataDir);
  await waitForConnection(browser);
  const description = await browser.execute(() => {
    const tab = document.querySelector(".session-tab.active");
    const id = tab?.getAttribute("aria-describedby") ?? "";
    return id ? document.getElementById(id)?.textContent?.trim() ?? "" : "";
  });
  assert(
    description.includes("127.0.0.1"),
    `Expected the active session tab to describe the host, saw ${JSON.stringify(description)}`,
  );
  assert((await terminalText(browser)).includes("user@host:~$"));
  return host;
}

/**
 * Open the terminal controls menu and wait for a rendered item.
 *
 * The menu is rebuilt on every open and a stale node can be removed while a
 * click is landing under parallel workers. Clicking the trigger when the menu
 * is already open closes it, so check for a real item first; if a stale menu
 * vanishes while waiting, retry the open instead of reading a dead node.
 */
async function openControlsMenu(browser, message) {
  const ready = () => browser.execute(() => {
    const trigger = document.querySelector(".tv-menu-btn");
    return trigger?.getAttribute("aria-expanded") === "true"
      && !!document.querySelector("#tv-control-menu .ctx-item");
  });
  const expanded = () => browser.execute(
    () => document.querySelector(".tv-menu-btn")?.getAttribute("aria-expanded") === "true",
  );
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!(await expanded())) await actOn(browser, ".tv-menu-btn");
    try {
      await browser.waitUntil(ready, { timeout: 2000, interval: 100, timeoutMsg: message });
      return;
    } catch {
      // A closing menu set aria-expanded false; loop and open it again.
    }
  }
  await browser.waitUntil(ready, { timeout: WAIT_MS, interval: 100, timeoutMsg: message });
}

// Suggestion scenarios need both switches on: the dropdown auto-show and the
// inline ghost text are independent, and a fresh smoke profile seeds both off.
// The controls menu is rebuilt on every open and a click can be lost while it
// closes under parallel workers, so set the same persisted keys and dispatch
// the same preference events the menu writes, then let the app's own listeners
// read them back. The menu wiring itself is asserted in `terminal-chrome`.
async function enableSuggestions(browser) {
  await browser.execute(() => {
    try {
      localStorage.setItem("comnd-suggestions", "1");
      localStorage.setItem("comnd-ghost-text", "1");
    } catch {
      // Storage refused: the app's in-memory value is not reachable from here.
    }
    window.dispatchEvent(new CustomEvent("comnd:suggestions", { detail: true }));
    window.dispatchEvent(new CustomEvent("comnd:ghost-text", { detail: true }));
  });
}

/** Wait until the ghost shows exactly `text` in a box the user can actually see. */
async function waitForGhost(browser, text, behavior) {
  await browser.waitUntil(async () => browser.execute((expected) => {
    const ghost = document.querySelector(".ghost-text");
    if (!ghost || ghost.textContent !== expected) return false;
    // `display` alone accepts a hidden ghost: `visibility: hidden` and a
    // collapsed box both leave the text unreadable on screen.
    const style = getComputedStyle(ghost);
    const rect = ghost.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility === "visible"
      && ghost.getClientRects().length > 0
      && rect.width > 0
      && rect.height > 0;
  }, text), {
    timeout: WAIT_MS,
    interval: 100,
    timeoutMsg: `${behavior}: expected the ghost to show '${text}'`,
  });
}

/**
 * What sits at the centre of `selector`, read in one execute. `elementFromPoint`
 * returns null for a point off screen, so those report `found: false` rather
 * than a hit that was never sampled. `index` picks among several matches, which
 * the side panel needs because it renders one copy button per example.
 */
async function hitTestCentre(browser, selector, index = 0) {
  return browser.execute((sel, at) => {
    const el = document.querySelectorAll(sel)[at];
    if (!el) return { missing: true };
    const name = (node) => (node
      ? `${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ""}`
      : "nothing");
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const onScreen = x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight;
    const hit = onScreen ? document.elementFromPoint(x, y) : null;
    return {
      missing: false,
      point: `${Math.round(x)},${Math.round(y)}`,
      onScreen,
      found: !!hit,
      self: !!hit && (hit === el || el.contains(hit)),
      hit: name(hit),
    };
  }, selector, index);
}

/**
 * One control's box and hit test at the window size the app opens with. `label`
 * names the owning scenario's assertion so a failure says which screen broke,
 * and `index` selects among several matches. The box must sit inside the window
 * and its centre must hit the control itself, which catches an element that is
 * on screen but covered by a sibling.
 *
 * `scroll` brings the control into view first, for a panel that scrolls by
 * design: the terminal side panel is `overflow-y: auto`, so a long entry puts
 * its last controls below the fold until the user scrolls. Only that vertical
 * scroll survives: `overflow-y: auto` makes the panel scroll horizontally too,
 * so `scrollIntoView` could pull a control that really overflows back into the
 * window and hide the regression it is meant to catch. Every ancestor's
 * horizontal offset is therefore restored before the box is read, and the
 * scroll and the measurement share one execute so the box always describes the
 * layout the assertions are about.
 */
async function assertControlInWindow(browser, selector, index, label, { scroll = false } = {}) {
  const name = selector.startsWith("#") ? selector : `${selector}[${index}]`;
  const box = await browser.execute((sel, at, bring) => {
    const el = document.querySelectorAll(sel)[at];
    if (!el) return null;
    if (bring) {
      const ancestors = [];
      for (let node = el.parentElement; node; node = node.parentElement) {
        ancestors.push([node, node.scrollLeft]);
      }
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
      for (const [node, left] of ancestors) node.scrollLeft = left;
    }
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: window.innerWidth,
      height: window.innerHeight,
    };
  }, selector, index, scroll);
  assert(box, `${label}: ${name} was never rendered`);
  assert(
    box.left >= 0 && box.top >= 0 && box.right <= box.width && box.bottom <= box.height,
    `${label}: ${name} is outside the window `
      + `(left ${Math.round(box.left)}, top ${Math.round(box.top)}, `
      + `right ${Math.round(box.right)}, bottom ${Math.round(box.bottom)}, `
      + `window ${box.width}x${box.height})`,
  );
  const hit = await hitTestCentre(browser, selector, index);
  assert(!hit.missing, `${label}: ${name} disappeared after its box was measured`);
  assert(
    hit.onScreen && hit.found && hit.self,
    `${label}: ${name} is not hit-testable at its centre `
      + `(point ${hit.point}, onScreen=${hit.onScreen}, found=${hit.found}, `
      + `self=${hit.self}, hit ${hit.hit})`,
  );
}

/**
 * The visible ghost's geometry, read in a single execute so the numbers cannot
 * come from two different renders. `expectedLeft` applies the placement formula
 * under test (`GhostText.positionAtCursor`): the left edge of `.xterm-screen`
 * plus one cell per column the cursor has advanced. Returns null when the ghost
 * has no box a user could see, so the caller's assertion fails rather than
 * measuring an invisible overlay.
 */
async function measureGhost(browser) {
  return browser.execute(() => {
    const ghost = document.querySelector(".ghost-text");
    const screen = document.querySelector(".xterm-screen");
    const term = window.__comndTerminal;
    const cols = term?.cols ?? 0;
    if (!ghost || !screen || !cols || !term) return null;
    const ghostRect = ghost.getBoundingClientRect();
    const ghostStyle = getComputedStyle(ghost);
    if (ghostStyle.display === "none"
      || ghostStyle.visibility !== "visible"
      || ghost.getClientRects().length === 0
      || ghostRect.width === 0
      || ghostRect.height === 0) return null;
    const rect = screen.getBoundingClientRect();
    const cellWidth = rect.width / cols;
    const cursorX = term.buffer.active.cursorX;
    return {
      left: ghost.getBoundingClientRect().left,
      cellWidth,
      cursorX,
      expectedLeft: rect.left + cursorX * cellWidth,
    };
  });
}

async function commandRoundTrip(browser, dataDir) {
  await createAndConnect(browser, dataDir);
  await waitForConnection(browser);
  const command = "echo smoke";
  const expected = [...Buffer.from(`${command}\r`)];
  await sendKeys(browser, command);
  await sendKeys(browser, "\uE007");
  const actual = await waitForBytes(browser, expected.length, "Command round-trip");
  assertBytes(actual, expected, "Command round-trip: mock received exact bytes once");
  const deadline = Date.now() + 5_000;
  let text = await terminalText(browser);
  while (!text.includes(command) && Date.now() < deadline) {
    await pause(100);
    text = await terminalText(browser);
  }
  const echoes = countOccurrences(text, command);
  assert.equal(echoes, 1, `Command round-trip: expected remote echo exactly once, saw ${echoes}`);
}

/**
 * Issue #329 — a `connection_lost` drop retries by itself and recovers when the
 * host returns. Stopping the mock disconnects the live session (the mock's
 * running-server future owns the shutdown broadcast), so this is the real drop
 * path, not a simulated event.
 */
async function autoReconnectScenario(browser, dataDir) {
  const host = await createAndConnect(browser, dataDir);
  await waitForConnection(browser);

  await invoke(browser, "test_stop_mock_server");
  await browser.waitUntil(
    async () => browser.execute(() => {
      const banner = document.querySelector(".tv-banner");
      return !!banner && !banner.classList.contains("hidden");
    }),
    { timeout: WAIT_MS, interval: 100, timeoutMsg: "Auto-reconnect: the drop banner did not appear" },
  );
  // The tab survives for the automatic attempts; it is not a clean end.
  await browser.waitUntil(
    async () => browser.execute(() =>
      document.querySelector(".session-tab.active")?.getAttribute("data-status") === "disconnected"),
    { timeout: WAIT_MS, interval: 100, timeoutMsg: "Auto-reconnect: the session tab did not show the drop" },
  );

  const copy = await browser.execute(
    () => document.querySelector(".tv-banner-msg")?.textContent?.trim() ?? "",
  );
  assert.match(
    copy,
    /reconnecting/i,
    `Auto-reconnect: the banner did not report the loop, saw ${JSON.stringify(copy)}`,
  );

  // Let the first attempt run and fail against the down host.
  await pause(1_500);

  const port = await invoke(browser, "test_smoke_server_at", {
    port: host.port,
    rejectAuth: false,
    muteOutput: false,
  });
  assert.equal(port, host.port, "Auto-reconnect: the mock did not come back on the host's port");

  await browser.waitUntil(
    async () => browser.execute(() =>
      document.querySelector(".session-tab.active")?.getAttribute("data-status") === "connected"),
    { timeout: 40_000, interval: 100, timeoutMsg: "Auto-reconnect: the session did not recover" },
  );
  // The separator is written with the first connected-phase output chunk; the
  // mock's shell banner is that chunk, so wait for it in the buffer.
  await browser.waitUntil(
    async () => /── reconnected \d{2}:\d{2}:\d{2} ──/.test(await terminalText(browser)),
    { timeout: 20_000, interval: 100, timeoutMsg: "Auto-reconnect: the reconnect separator is missing" },
  );
  await waitForTerminal(
    browser,
    "user@host:~$",
    "Auto-reconnect: the recovered session did not reach a prompt",
    10_000,
  );

  // Input reaches the restarted host (the mock echoes keystrokes).
  await sendKeys(browser, "echo back");
  await waitForTerminal(browser, "echo back", "Auto-reconnect: the recovered session did not accept input", 10_000);
}

/**
 * Issue #314 / ADR-031 — a paste containing line breaks must not reach the
 * device until the user sends the modal's contents.
 */
async function multiLinePasteScenario(browser, dataDir) {
  await createAndConnect(browser, dataDir);
  await waitForConnection(browser);
  const pasted = "show run\nshow version\n";
  await pasteText(browser, pasted);
  await waitForSelector(
    browser,
    ".paste-confirm-text",
    "Multi-line paste: the confirmation modal did not open",
  );
  const held = await browser.execute(
    () => document.querySelector(".paste-confirm-text")?.value ?? null,
  );
  assert.equal(held, pasted, "Multi-line paste: the modal did not hold the clipboard text");
  // Give a gate that failed to stop xterm time to transmit before asserting
  // nothing arrived; a read taken immediately would pass by timing alone.
  await pause(300);
  const early = await readBytes(browser);
  assert.deepEqual(
    early,
    [],
    `Multi-line paste: ${early.length} byte(s) reached the host before Send ${escapeBytes(early)}`,
  );
  await actOn(browser, ".paste-confirm-send");
  const expected = [...Buffer.from(pasted)];
  const actual = await waitForBytes(
    browser,
    expected.length,
    "Multi-line paste: host did not receive both lines",
  );
  assertBytes(actual, expected, "Multi-line paste: host received exactly the pasted bytes");
}

/**
 * 0.7.0 regression: the app must quit when the user closes it.
 *
 * The main window registers a close-requested listener (so a docked width
 * dragged inside its 400 ms debounce is flushed on the way out), and Tauri then
 * leaves the close to that listener: the `@tauri-apps/api` wrapper destroys the
 * window itself. `destroy` is a permissioned command, so without
 * `core:window:allow-destroy` the request is rejected inside the event handler
 * and the title-bar cross, the OS window close and the taskbar Close are all
 * silently ignored — which is what shipped in 0.7.0. Nothing else in the suite
 * quits through the window (teardown kills the driver), so this is the guard on
 * that path. No live session is open, so the close is the silent one; a live
 * session prompts first (issue #191).
 *
 * Exit is proven twice: WebDriver loses the session, and the OS no longer has
 * the process. The second check is not redundant — WebKitGTK reports a clean
 * quit and a crashed page with the same "session deleted" error, so only the
 * process can tell them apart (which is why the app reports its own PID).
 */
async function appCloseScenario(browser) {
  const closeButton = '.title-bar-controls button[aria-label="Close"]';
  await waitFor(
    browser,
    () => !!document.querySelector('.title-bar-controls button[aria-label="Close"]'),
    "App close: the title-bar Close button never rendered",
  );
  const pid = await invoke(browser, "test_smoke_pid");
  assert(Number.isInteger(pid) && pid > 0, `App close: the app reported no usable PID (${pid})`);
  await actOn(browser, closeButton);

  const until = Date.now() + WAIT_MS;
  for (;;) {
    let handles = [];
    let sessionGone = false;
    try {
      handles = await windowHandles(browser);
    } catch (error) {
      // Only a session that WebDriver names as gone counts; anything else (a
      // transport failure with the window still up) fails the scenario.
      if (!SESSION_GONE.test(String(error?.message ?? error))) throw error;
      sessionGone = true;
    }
    if (sessionGone || handles.length === 0) {
      // The session is gone; a crashed page looks the same from WebDriver, so
      // the process is the proof that the user's close was honoured.
      if (await waitForProcessExit(pid, 10_000)) return;
      throw new Error(
        `App close: WebDriver lost the session but process ${pid} is still running `
        + "(a crashed page, not a close)",
      );
    }
    if (Date.now() >= until) {
      throw new Error(
        `App close: ${handles.length} window(s) still open ${WAIT_MS} ms after clicking the title-bar cross`,
      );
    }
    await pause(100);
  }
}

/**
 * Issue #287 — the full-height nav shell, approved user layout.
 *
 * The nav starts at the window top and stops above the full-width status bar;
 * the title bar and content column start at the nav's right edge; Connections
 * aligns with the content top; Settings lives in the nav footer while the live
 * sessions control stays in the status bar. Collapse works by mouse and
 * keyboard, keeps the toggle in the top-left slot, persists its state, and the
 * dropup stays unclipped while the nav is hidden.
 */
async function shellLayoutScenario(browser, dataDir) {
  await installSmokeHelpers(browser);
  await createAndConnect(browser, dataDir);
  await waitForConnection(browser);
  // createAndConnect refreshes the page, which discards the helper's
  // transition-disabling style; re-install it before measuring the collapse.
  await installSmokeHelpers(browser);

  const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance;

  const expanded = await browser.execute(() => {
    const box = (sel) => {
      const element = document.querySelector(sel);
      if (!element) return null;
      const b = element.getBoundingClientRect();
      return {
        x: b.x, y: b.y, width: b.width, height: b.height,
        right: b.right, bottom: b.bottom,
      };
    };
    return {
      nav: box(".app-nav-shell"),
      toggle: box("#nav-collapse-btn"),
      title: box(".title-bar"),
      content: box(".app-content"),
      status: box(".statusbar"),
      sessions: box(".sb-sessions"),
      settings: box("#nav-settings"),
      connections: box('.nav-section[data-section="connections"] .nav-section-header'),
      viewport: { width: innerWidth, height: innerHeight },
      navOverflowX: getComputedStyle(document.querySelector(".app-nav")).overflowX,
    };
  });

  assert(expanded.nav, "Shell: the nav shell did not render");
  assert(expanded.status, "Shell: the status bar did not render");
  assert(near(expanded.nav.y, 0),
    `Shell: the nav must start at the window top (y=${expanded.nav.y})`);
  assert(expanded.nav.bottom <= expanded.status.y - 1,
    `Shell: the nav must stop above the status bar `
    + `(nav bottom ${expanded.nav.bottom}, status top ${expanded.status.y})`);
  assert(expanded.title.x >= expanded.nav.right - 1,
    `Shell: the title bar crosses the nav (title left ${expanded.title.x}, nav right ${expanded.nav.right})`);
  assert(expanded.content.x >= expanded.nav.right - 1,
    `Shell: the content column crosses the nav (content left ${expanded.content.x}, nav right ${expanded.nav.right})`);
  assert(expanded.status.x <= expanded.nav.x + 1
    && expanded.status.right >= expanded.viewport.width - 9,
  `Shell: the status bar must span the app width `
    + `(${expanded.status.x}..${expanded.status.right} in ${expanded.viewport.width})`);
  assert(near(expanded.connections.y, expanded.content.y),
    `Shell: the Connections row must align with the content top `
    + `(${expanded.connections.y} vs ${expanded.content.y})`);
  assert(expanded.settings && expanded.settings.bottom <= expanded.nav.bottom + 1,
    "Shell: Settings must sit inside the nav footer");
  assert(expanded.settings.x >= expanded.nav.x && expanded.settings.x < expanded.nav.x + 40,
    `Shell: Settings must be left-aligned at the nav foot (x=${expanded.settings.x})`);
  assert(expanded.sessions && expanded.sessions.x >= expanded.status.x,
    "Shell: the live-sessions control must stay in the status bar");
  assert.equal(expanded.navOverflowX, "auto",
    "Shell: .app-nav must keep its scroll box (ADR 024)");
  assert(expanded.toggle.y < 44,
    `Shell: the toggle must stay in the top-left band (y=${expanded.toggle.y})`);

  // Mouse: collapse from the nav toggle, reveal from the floating control.
  await actOn(browser, "#nav-collapse-btn");
  await waitFor(browser, () => document.querySelector("#app")?.classList.contains("nav-collapsed"),
    "Shell: clicking the nav toggle did not collapse the panel");
  await actOn(browser, "#nav-reveal-btn");
  await waitFor(browser, () => !document.querySelector("#app")?.classList.contains("nav-collapsed"),
    "Shell: clicking the reveal control did not expand the panel");

  // Keyboard: Enter on the toggle collapses and the reveal control takes focus.
  await browser.execute(() => document.querySelector("#nav-collapse-btn")?.focus());
  await browser.keys(["\uE007"]);
  await waitFor(browser, () => document.querySelector("#app")?.classList.contains("nav-collapsed"),
    "Shell: Enter on the nav toggle did not collapse the panel");
  const collapsed = await browser.execute(() => {
    const box = (sel) => {
      const element = document.querySelector(sel);
      if (!element) return null;
      const b = element.getBoundingClientRect();
      return {
        x: b.x, y: b.y, width: b.width, height: b.height,
        right: b.right, bottom: b.bottom,
      };
    };
    const shell = document.querySelector(".app-nav-shell");
    return {
      nav: box(".app-nav-shell"),
      reveal: box("#nav-reveal-btn"),
      title: box(".title-bar"),
      status: box(".statusbar"),
      sessions: box(".sb-sessions"),
      activeId: document.activeElement?.id ?? "",
      shellInert: shell.inert,
      shellHidden: shell.getAttribute("aria-hidden"),
      toggleExpanded: document.querySelector("#nav-collapse-btn")?.getAttribute("aria-expanded"),
    };
  });
  assert(collapsed.nav.width < 1,
    `Shell: the collapsed nav must be hidden (width ${collapsed.nav.width})`);
  assert.equal(collapsed.shellInert, true, "Shell: the collapsed nav must be inert");
  assert.equal(collapsed.shellHidden, "true", "Shell: the collapsed nav must be aria-hidden");
  assert.equal(collapsed.toggleExpanded, "false",
    "Shell: the collapse control must report aria-expanded=false");
  assert.equal(collapsed.activeId, "nav-reveal-btn",
    `Shell: focus must move to the reveal control (${collapsed.activeId})`);
  assert(near(collapsed.reveal.x, expanded.toggle.x) && near(collapsed.reveal.y, expanded.toggle.y),
    `Shell: the reveal control must keep the toggle's top-left slot `
    + `(${collapsed.reveal.x},${collapsed.reveal.y} vs ${expanded.toggle.x},${expanded.toggle.y})`);
  assert(collapsed.title.x <= expanded.nav.x + 1,
    `Shell: the content column must expand into the nav's space (title left ${collapsed.title.x})`);
  assert(near(collapsed.status.x, expanded.status.x)
    && near(collapsed.status.right, expanded.status.right),
  "Shell: the status bar must not move when the nav collapses");
  assert(near(collapsed.sessions.x, expanded.sessions.x),
    "Shell: the live-sessions control must not move when the nav collapses");

  // Dropup: appended to the document body, fixed, above the status bar and
  // hit-testable at its centre — the nav shell/footer cannot clip it.
  await actOn(browser, ".sb-sessions");
  await waitForSelector(browser, "#session-menu", "Shell: the live-session dropup did not open");
  const menu = await browser.execute(() => {
    const element = document.querySelector("#session-menu");
    const b = element.getBoundingClientRect();
    const status = document.querySelector(".statusbar").getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return {
      parentIsBody: element.parentElement === document.body,
      position: getComputedStyle(element).position,
      left: b.left, top: b.top, right: b.right, bottom: b.bottom,
      viewportWidth: innerWidth, viewportHeight: innerHeight,
      statusTop: status.top,
      hitInside: !!hit && (hit === element || element.contains(hit)),
    };
  });
  assert(menu.parentIsBody && menu.position === "fixed",
    "Shell: the dropup must stay fixed on the document body");
  assert(menu.left >= 0 && menu.right <= menu.viewportWidth
    && menu.top >= 0 && menu.bottom <= menu.viewportHeight,
  `Shell: the dropup is outside the viewport (${JSON.stringify(menu)})`);
  assert(menu.bottom <= menu.statusTop,
    `Shell: the dropup must sit above the status bar (bottom ${menu.bottom}, status top ${menu.statusTop})`);
  assert(menu.hitInside, "Shell: the dropup is covered or clipped at its centre");
  // actOn clicks programmatically and does not focus the button. Put focus on
  // the anchor first, as a real mouse click does, so the menu owns Escape.
  await browser.execute(() => document.querySelector(".sb-sessions")?.focus());
  await browser.keys(["\uE00C"]);
  await waitFor(browser, () => !document.querySelector("#session-menu"),
    "Shell: Escape did not close the live-session dropup");

  // Expand from the reveal control; focus returns to the nav toggle.
  await browser.execute(() => document.querySelector("#nav-reveal-btn")?.focus());
  await browser.keys(["\uE007"]);
  await waitFor(browser, () => !document.querySelector("#app")?.classList.contains("nav-collapsed"),
    "Shell: Enter on the reveal control did not expand the panel");
  const reexpanded = await browser.execute(() => ({
    activeId: document.activeElement?.id ?? "",
    navWidth: document.querySelector(".app-nav-shell").getBoundingClientRect().width,
    shellInert: document.querySelector(".app-nav-shell").inert,
    toggleExpanded: document.querySelector("#nav-collapse-btn")?.getAttribute("aria-expanded"),
  }));
  assert(reexpanded.navWidth > 200,
    `Shell: the expanded nav must restore its width (${reexpanded.navWidth})`);
  assert.equal(reexpanded.shellInert, false, "Shell: the expanded nav must not be inert");
  assert.equal(reexpanded.toggleExpanded, "true",
    "Shell: the collapse control must report aria-expanded=true");
  assert.equal(reexpanded.activeId, "nav-collapse-btn",
    `Shell: focus must return to the in-nav toggle (${reexpanded.activeId})`);

  // Shortcut: Ctrl+Shift+N toggles without stealing focus from the status bar.
  await browser.execute(() => document.querySelector(".sb-sessions")?.focus());
  await browser.keys(["\uE009", "\uE008", "n", "\uE000"]);
  await waitFor(browser, () => document.querySelector("#app")?.classList.contains("nav-collapsed"),
    "Shell: Ctrl+Shift+N did not collapse the nav");
  const shortcutFocused = await browser.execute(() => ({
    className: document.activeElement?.className ?? "",
    hidden: document.querySelector(".app-nav-shell").getAttribute("aria-hidden"),
  }));
  assert(shortcutFocused.className.includes("sb-sessions"),
    `Shell: the shortcut must not move focus out of the status bar (${shortcutFocused.className})`);
  assert.equal(shortcutFocused.hidden, "true",
    "Shell: the shortcut must leave the nav collapsed");

  // Settings still opens while the nav is hidden (keyboard path).
  await browser.keys(["\uE009", ",", "\uE000"]);
  await waitForSelector(browser, ".settings-nav-item",
    "Shell: Ctrl+, did not open Settings while the nav was collapsed");
  const settingsWhileHidden = await browser.execute(() => ({
    collapsed: document.querySelector("#app")?.classList.contains("nav-collapsed"),
    view: document.querySelector(".sb-view")?.textContent ?? "",
  }));
  assert.equal(settingsWhileHidden.collapsed, true,
    "Shell: opening Settings must not force the nav open");
  assert.equal(settingsWhileHidden.view, "Settings",
    `Shell: the status bar must report the Settings view (${settingsWhileHidden.view})`);

  await browser.keys(["\uE009", "\uE008", "n", "\uE000"]);
  await waitFor(browser, () => !document.querySelector("#app")?.classList.contains("nav-collapsed"),
    "Shell: Ctrl+Shift+N did not expand the nav again");

  // Return to the live session so the terminal view, and its xterm textarea,
  // are really on screen: a hidden textarea cannot take focus, and then the
  // keystroke would never reach the terminal handler this assertion covers.
  await actOn(browser, ".sb-sessions");
  await waitForSelector(browser, "#session-menu", "Shell: the live-session list did not open");
  await actOn(browser, "#session-menu .session-menu-item");
  await waitFor(browser, () => document.querySelector(".sb-view")?.textContent === "Terminal",
    "Shell: selecting the live session did not return to the terminal");

  // With the terminal focused the chord must collapse the nav and must not
  // reach the remote: xterm would otherwise encode Ctrl+Shift+N as Ctrl+N and
  // send 0x0e to the shell while the nav also toggled.
  await browser.execute(() => document.querySelector(".xterm-helper-textarea")?.focus());
  assert(await browser.execute(() =>
    document.activeElement?.classList.contains("xterm-helper-textarea") === true),
  "Shell: the terminal textarea did not take focus before the shortcut");
  const bytesBefore = (await invoke(browser, "test_smoke_received")).length;
  await sendKeys(browser, ["\uE009", "\uE008", "n", "\uE000"]);
  await waitFor(browser, () => document.querySelector("#app")?.classList.contains("nav-collapsed"),
    "Shell: Ctrl+Shift+N did not collapse the nav with the terminal focused");
  await pause(300);
  const bytesAfter = (await invoke(browser, "test_smoke_received")).length;
  assert.equal(bytesAfter, bytesBefore,
    `Shell: Ctrl+Shift+N with terminal focus sent ${bytesAfter - bytesBefore} byte(s) to the remote`);
  await sendKeys(browser, ["\uE009", "\uE008", "n", "\uE000"]);
  await waitFor(browser, () => !document.querySelector("#app")?.classList.contains("nav-collapsed"),
    "Shell: the terminal-focus chord did not expand the nav again");

  // The footer button works from the terminal view, where no Settings pane is
  // already on screen. Views are persistent wrappers hidden with display:none,
  // so the status-bar view label is the live signal, not the rows' presence.
  await actOn(browser, "#nav-settings");
  await waitFor(browser, () => document.querySelector(".sb-view")?.textContent === "Settings",
    "Shell: the nav footer Settings button did not open Settings");
  await waitForSelector(browser, ".settings-nav-item",
    "Shell: the settings pane did not render after the footer click", { visible: true });
  assert(await browser.execute(() => {
    const button = document.querySelector("#nav-settings");
    return !!button && button.getBoundingClientRect().bottom
      <= document.querySelector(".app-nav-shell").getBoundingClientRect().bottom + 1;
  }), "Shell: Settings must remain in the nav footer after reopening");
}

async function main() {
  if (runUnderXvfb(import.meta.url)) return;

  if (!skipBuild) buildApp();

  const tests = [
    {
      name: "app-close",
      // The scenario ends with the app gone, so there is no mock or session to
      // tidy through it; the harness kills the driver either way.
      teardown: async () => {},
      run: appCloseScenario,
    },
    {
      name: "launch-and-connect",
      run: launchAndConnect,
    },
    {
      name: "shell-layout",
      run: shellLayoutScenario,
    },
    {
      name: "command-round-trip",
      run: (browser, dataDir) => commandRoundTrip(browser, dataDir),
    },
    {
      name: "auto-reconnect",
      run: (browser, dataDir) => autoReconnectScenario(browser, dataDir),
    },
    {
      name: "multi-line-paste",
      run: (browser, dataDir) => multiLinePasteScenario(browser, dataDir),
    },
    {
      name: "terminal-events",
      async run(browser, dataDir) {
        const eventName = "DeviceAddressEventWithoutAnySpaces123456";
        const assertEventLayout = async (label) => {
          const layout = await browser.execute(() => {
            const panel = document.querySelector(".event-panel");
            const list = panel.querySelector(".event-list");
            const filters = panel.querySelector(".event-filters");
            return {
              bottom: list.getBoundingClientRect().bottom,
              viewportBottom: innerHeight,
              listHeight: list.clientHeight,
              filtersFit: filters.scrollWidth <= filters.clientWidth + 1,
              headingsFit: [...panel.querySelectorAll(".event-item-heading")]
                .every((heading) => heading.scrollWidth <= heading.clientWidth + 1),
            };
          });
          assert(layout.bottom <= layout.viewportBottom + 1 && layout.listHeight >= 40,
            `${label}: event list must scroll inside the panel, not below the window`);
          assert(layout.filtersFit && layout.headingsFit,
            `${label}: event labels must wrap without horizontal clipping`);
        };
        await openSettings(browser);
        await openSettingsItem(browser, "terminal");
        await actOn(browser, "#event-add");
        await waitForSelector(browser, ".event-rule-modal", "Events: editor did not open");
        assert.equal(await browser.execute(() => document.querySelector("#event-color")?.type), "color",
          "Events: marker color must use a visible color picker");
        assert.equal(await browser.execute(() => document.querySelector("#event-case-sensitive")?.checked), false,
          "Events: case-sensitive matching must default off");
        await browser.execute(() => document.documentElement.style.setProperty("--text-scale", "1.5"));
        const fieldsAlign = await browser.execute(() => {
          const name = document.querySelector("#event-name").getBoundingClientRect();
          const color = document.querySelector("#event-color").getBoundingClientRect();
          return Math.abs(name.top - color.top) <= 1 && Math.abs(name.height - color.height) <= 1;
        });
        assert(fieldsAlign, "Events: color picker must align with the name field at enlarged text size");
        await browser.execute(() => document.documentElement.style.removeProperty("--text-scale"));
        await setInput(browser, "#event-name", eventName);
        await setInput(browser, "#event-values", "10.0.0.1");
        await actOn(browser, '[name="event-platform"][value="linux-bash"]');
        await actOn(browser, '[name="event-platform"][value="cisco-iosxe"]');
        await actOn(browser, '#event-rule-form button[type="submit"]');
        await waitFor(browser, () => !document.querySelector(".event-rule-modal"),
          "Events: valid multi-platform rule did not save");
        assert.equal(await browser.execute(() => !!document.querySelector('[data-event-edit="commands"]')), false,
          "Events: User commands must not have an editor");
        assert.equal(await browser.execute(() => !!document.querySelector('[data-event-delete="commands"]')), false,
          "Events: User commands must not have a delete control");
        const disabledName = "Disabled smoke event 375";
        await actOn(browser, "#event-add");
        await waitForSelector(browser, ".event-rule-modal", "Events: hidden-rule editor did not open");
        await setInput(browser, "#event-name", disabledName);
        await setInput(browser, "#event-values", "mock Linux");
        await actOn(browser, "#event-all-platforms");
        await actOn(browser, "#event-visible");
        assert.equal(await browser.execute(() => document.querySelector("#event-visible")?.checked), false,
          "Events: the default-visible checkbox did not turn off");
        await actOn(browser, '#event-rule-form button[type="submit"]');
        await waitFor(browser, () => !document.querySelector(".event-rule-modal"),
          "Events: hidden rule did not save");
        await browser.waitUntil(async () => {
          const configured = await invoke(browser, "get_app_config");
          return configured.terminal_events.rules.some((rule) => rule.name === disabledName && rule.visible === false);
        }, { timeout: WAIT_MS, interval: 100, timeoutMsg: "Events: hidden rule visibility did not persist" });
        await actOn(browser, '[data-event-delete="warnings"]');
        await waitForSelector(browser, ".delete-confirm", "Events: deleting an event did not ask for confirmation");
        await actOn(browser, ".delete-confirm .confirm-ok");
        await waitFor(browser, () => !document.querySelector('[data-event-delete="warnings"]'),
          "Events: the deleted event is still listed");
        await browser.waitUntil(async () => {
          const configured = await invoke(browser, "get_app_config");
          return !configured.terminal_events.rules.some((rule) => rule.id === "warnings");
        }, { timeout: WAIT_MS, interval: 100, timeoutMsg: "Events: deleting an event did not persist" });
        await actOn(browser, "#events-enabled");
        await browser.waitUntil(async () => (await invoke(browser, "get_app_config")).terminal_events.enabled,
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "Events: global enable did not persist" });

        // createAndConnect reloads the app: collection must come from saved settings.
        await createAndConnect(browser, dataDir);
        await waitForConnection(browser);
        const reloaded = await invoke(browser, "get_app_config");
        assert(!reloaded.terminal_events.rules.some((rule) => rule.id === "warnings"),
          "Events: the deleted event returned after an app reload");
        const disabledRule = reloaded.terminal_events.rules.find((rule) => rule.name === disabledName);
        assert(disabledRule && disabledRule.visible === false,
          "Events: the hidden rule was lost or became visible after an app reload");
        await sendKeys(browser, "echo event-smoke");
        await sendKeys(browser, "\uE007");
        await panelShortcut(browser);
        await actOn(browser, "#tv-sidebar .sb-toggle-events");
        await browser.waitUntil(async () => browser.execute((ruleId, name) => {
          const filters = [...document.querySelectorAll(".event-filter input")];
          return filters.some((input) => input.value === "commands")
            && !filters.some((input) => input.value === ruleId)
            && ![...document.querySelectorAll(".event-filter-name")]
              .some((label) => label.textContent === name);
        }, disabledRule.id, disabledName), {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Events: disabled event appeared in a new session's filter list",
        });
        await waitFor(browser, () => [...document.querySelectorAll(".event-item-text")]
          .some((item) => item.textContent.includes("echo event-smoke")),
        "Events: submitted command was not collected");
        await browser.waitUntil(async () => browser.execute((name) =>
          [...document.querySelectorAll(".event-item-heading")].some((item) => item.textContent.includes(name)), eventName),
        { timeout: WAIT_MS, interval: 100, timeoutMsg:
          "Events: platform-tagged rule did not match remote output" });
        assert.equal(await browser.execute((name) =>
          [...document.querySelectorAll(".event-item-heading")].some((item) => item.textContent.includes(name)), disabledName), false,
        "Events: disabled event produced an event row");
        await waitFor(browser, () => {
          const canvas = document.querySelector(".xterm-decoration-overview-ruler");
          const pixels = canvas?.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
          if (!pixels) return false;
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i] === 167 && pixels[i + 1] === 139 && pixels[i + 2] === 250 && pixels[i + 3] > 0) return true;
          }
          return false;
        }, "Events: native xterm overview ruler did not paint the event color");
        await actOn(browser, '.event-filter input[value="commands"]');
        await waitFor(browser, () => ![...document.querySelectorAll(".event-item-heading")]
          .some((item) => item.textContent.includes("User commands")),
        "Events: live type filter did not remove commands");
        await actOn(browser, ".event-item");
        await waitForSelector(browser, ".event-item.selected", "Events: source navigation did not select the event");
        await waitForSelector(browser, ".xterm-decoration.terminal-event-highlight",
          "Events: clicking an event did not highlight its line");
        const highlight = await browser.execute(() => {
          const marks = [...document.querySelectorAll(".xterm-decoration.terminal-event-highlight")];
          const screen = document.querySelector(".xterm-screen");
          return {
            count: marks.length,
            width: marks[0]?.getBoundingClientRect().width ?? 0,
            screen: screen?.getBoundingClientRect().width ?? 0,
          };
        });
        assert.equal(highlight.count, 1, "Events: exactly one source line must be highlighted");
        assert(highlight.width >= highlight.screen - 2,
          `Events: the highlighted line did not span the terminal (${highlight.width}px of ${highlight.screen}px)`);
        await assertEventLayout("Events docked");

        // A temporary event is session-only: added from the panel with an
        // automatic colour, it matches retained output, paints its own ruler
        // mark, and disappears when removed.
        await setInput(browser, "#event-temporary-input", "mock Linux");
        await actOn(browser, '.event-temporary-form button[type="submit"]');
        await waitForSelector(browser, ".event-filter-temporary", "Events: temporary event chip did not appear");
        await waitFor(browser, () => [...document.querySelectorAll(".event-item-heading")]
          .some((item) => item.textContent.includes("mock Linux")),
        "Events: temporary event did not match retained output");
        await waitFor(browser, () => {
          const chip = document.querySelector(".event-filter-temporary .event-color");
          const canvas = document.querySelector(".xterm-decoration-overview-ruler");
          const pixels = canvas?.getContext("2d")?.getImageData(0, 0, canvas.width, canvas.height).data;
          if (!chip || !pixels) return false;
          const [r, g, b] = getComputedStyle(chip).backgroundColor.match(/\d+/g).map(Number);
          for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i] === r && pixels[i + 1] === g && pixels[i + 2] === b && pixels[i + 3] > 0) return true;
          }
          return false;
        }, "Events: temporary event did not paint its automatic colour on the ruler");
        await actOn(browser, ".event-filter-remove");
        await waitFor(browser, () => !document.querySelector(".event-filter-temporary"),
          "Events: removing the temporary event left its chip behind");
        await waitFor(browser, () => ![...document.querySelectorAll(".event-item-heading")]
          .some((item) => item.textContent.includes("mock Linux")),
        "Events: removing the temporary event left its matches behind");

        await panelShortcut(browser);
        await waitForWindowCount(browser, 2, "Events: undocking did not open the panel window");
        const panel = await switchToWindow(browser, "panel", "Events: could not enter undocked panel");
        await waitForSelector(browser, "#event-search", "Events: undocked event view did not arrive");
        await resizeWindow(browser, 360, 600);
        await browser.execute(() => {
          document.documentElement.style.setProperty("--text-scale", "1.5");
          document.documentElement.dataset.theme = "light";
        });
        await assertEventLayout("Events undocked, narrow and enlarged");
        await setInput(browser, "#event-search", "no-matching-event");
        await waitFor(browser, () => document.querySelector(".event-summary")?.textContent === "0 matching events",
          "Events: undocked search did not round-trip to the active terminal");
        await actOn(browser, "#panel-dock");
        await browser.switchToWindow(panel.previous);
        await waitForNoWindow(browser, "panel", "Events: docking left the panel window open");
        await setInput(browser, "#event-search", "");
        await waitForSelector(browser, ".event-item", "Events: redocked search did not restore events");
        const wrapped = `error: ${"link down ".repeat(60)}end`;
        await browser.execute((text) => new Promise((resolve) => {
          window.__comndTerminal.write(`\r\n${text}\r\n`, resolve);
        }), wrapped);
        await browser.waitUntil(async () => browser.execute((expected) =>
          [...document.querySelectorAll(".event-item-text")].some((item) => item.textContent === expected), wrapped),
        { timeout: WAIT_MS, interval: 100, timeoutMsg: "Events: wrapped output lost text at a row boundary" });
        // The window reaching its new size is not the terminal reflowing: the
        // view refits from a ResizeObserver, so wait for the column count to
        // move before asking whether the event survived the rewrap.
        const colsBefore = await browser.execute(() => window.__comndTerminal.cols);
        await resizeWindow(browser, 1040, 760);
        await browser.waitUntil(
          async () => (await browser.execute(() => window.__comndTerminal.cols)) !== colsBefore,
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "Events: the terminal did not reflow after the resize" },
        );
        await browser.waitUntil(async () => browser.execute((expected) =>
          [...document.querySelectorAll(".event-item-text")].some((item) => item.textContent === expected), wrapped),
        { timeout: WAIT_MS, interval: 100, timeoutMsg: "Events: native buffer reflow lost the event" });
        await assertEventLayout("Events docked with wrapped output");
        await browser.execute(() => window.__comndTerminal.clear());
        await waitFor(browser, () => document.querySelector(".event-summary")?.textContent === "0 matching events",
          "Events: native terminal clear did not expire source markers");
      },
    },
    {
      name: "suggestion-accept",
      async run(browser, dataDir) {
        await launchAndConnect(browser, dataDir);
        await enableSuggestions(browser);
        await sendKeys(browser, "ip r");
        await waitForGhost(browser, "oute", "Suggestion accept");
        // Suggestions auto-open the dropdown, so both overlays are on screen and
        // both hit-tests run here rather than in a scenario of their own.
        const overlays = await browser.execute(() => {
          // A visible overlay means a box the user can see, not merely a
          // non-`none` display: `visibility: hidden` and a collapsed box both
          // leave nothing on screen while the text and geometry still read.
          const visible = (el) => {
            if (!el) return false;
            const style = getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return style.display !== "none"
              && style.visibility === "visible"
              && el.getClientRects().length > 0
              && rect.width > 0
              && rect.height > 0;
          };
          const name = (el) => el
            ? `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}`
            : "nothing";
          const ghost = document.querySelector(".ghost-text");
          const dropdown = document.querySelector(".suggestion-dropdown");
          if (!visible(ghost) || !visible(dropdown)) {
            return { ghostUp: visible(ghost), dropdownUp: visible(dropdown) };
          }
          // Centre point, whether that point is on screen at all, and what sits
          // there. Outside the viewport elementFromPoint returns null, which
          // would otherwise read as "the overlay did not swallow the click" and
          // pass a test that never actually sampled the overlay.
          const probe = (el) => {
            const r = el.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const y = r.top + r.height / 2;
            const onScreen = x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight;
            const hit = onScreen ? document.elementFromPoint(x, y) : null;
            return {
              point: `${Math.round(x)},${Math.round(y)}`,
              onScreen,
              found: !!hit,
              hit: name(hit),
              holds: !!hit && (hit === el || el.contains(hit)),
            };
          };
          const ghostProbe = probe(ghost);
          const dropdownProbe = probe(dropdown);
          return { ghostUp: true, dropdownUp: true, ghostProbe, dropdownProbe };
        });
        assert(overlays.ghostUp && overlays.dropdownUp,
          "Suggestion accept: expected both the ghost and the dropdown to be visible for 'ip r'");
        const { ghostProbe, dropdownProbe } = overlays;
        assert(ghostProbe.onScreen && ghostProbe.found,
          `Suggestion accept: could not sample the ghost at ${ghostProbe.point} `
          + `(on screen: ${ghostProbe.onScreen}, hit ${ghostProbe.hit})`);
        assert(!ghostProbe.holds,
          `Suggestion accept: the ghost is not click-through at its centre `
          + `(hit ${ghostProbe.hit} at ${ghostProbe.point})`);
        assert(dropdownProbe.onScreen && dropdownProbe.found,
          `Suggestion accept: could not sample the dropdown at ${dropdownProbe.point} `
          + `(on screen: ${dropdownProbe.onScreen}, hit ${dropdownProbe.hit})`);
        assert(dropdownProbe.holds,
          `Suggestion accept: nothing clickable at the dropdown centre `
          + `(hit ${dropdownProbe.hit} at ${dropdownProbe.point})`);
        // The ghost is anchored to the cursor cell, so its absolute left edge is
        // the screen's left edge plus one cell per cursor column. Checking only
        // the shift below would pass a ghost parked a cell behind the cursor,
        // since that one moves by a cell too.
        const anchor = await measureGhost(browser);
        assert(anchor,
          "Suggestion accept: could not measure the ghost before typing 'o' "
          + "(missing, hidden, or without a non-empty box)");
        const anchorOff = anchor.left - anchor.expectedLeft;
        assert(Math.abs(anchorOff) <= 1,
          `Suggestion accept: the ghost starts ${(anchorOff / anchor.cellWidth).toFixed(2)} cells `
          + `from the cursor cell at column ${anchor.cursorX} `
          + `(${anchor.cellWidth.toFixed(1)}px per cell)`);
        // One more character must move the ghost exactly one cell right. A
        // one-render-stale anchor leaves the remainder sitting over the
        // character it is meant to continue.
        await sendKeys(browser, "o");
        await waitForGhost(browser, "ute", "Suggestion accept");
        const shifted = await measureGhost(browser);
        assert(shifted,
          "Suggestion accept: could not measure the ghost after typing 'o' "
          + "(missing, hidden, or without a non-empty box)");
        const cells = (shifted.left - anchor.left) / shifted.cellWidth;
        assert(Math.abs(cells - 1) <= 1 / shifted.cellWidth,
          `Suggestion accept: the ghost moved ${cells.toFixed(2)} cells `
          + `(${shifted.cellWidth.toFixed(1)}px per cell) for one character`);
        const shiftedOff = shifted.left - shifted.expectedLeft;
        assert(Math.abs(shiftedOff) <= 1,
          `Suggestion accept: the ghost ended ${(shiftedOff / shifted.cellWidth).toFixed(2)} cells `
          + `from the cursor cell at column ${shifted.cursorX}`);
        await sendKeys(browser, "\uE004");
        await sendKeys(browser, "\uE007");
        const expected = [...Buffer.from("ip route\r")];
        const actual = await waitForBytes(browser, expected.length, "Suggestion accept");
        assertBytes(actual, expected, "Suggestion accept: only the completion remainder was sent");
        await waitForTerminal(browser, "ip route");
        const seen = countOccurrences(await terminalText(browser), "ip route");
        assert.equal(seen, 1,
          `Suggestion accept: expected 'ip route' in the terminal exactly once, saw ${seen}`);
      },
    },
    {
      name: "prefix-suggestion",
      async run(browser, dataDir) {
        await launchAndConnect(browser, dataDir);
        await enableSuggestions(browser);
        // The engine strips the `sudo` prefix and matches `system` against the
        // inner command, ghosting its remainder.
        // The ghost after the trailing space is where the pre-echo overlap
        // showed: it must sit on the echoed cursor, one cell past the space.
        await sendKeys(browser, "sudo ");
        await waitFor(browser, () => {
          const ghost = document.querySelector(".ghost-text");
          return !!ghost
            && ghost.textContent !== ""
            && getComputedStyle(ghost).display !== "none"
            && ghost.getClientRects().length > 0;
        }, "Prefix suggestion: no ghost after 'sudo '");
        const spaced = await measureGhost(browser);
        assert(spaced, "Prefix suggestion: could not measure the ghost after 'sudo '");
        const spacedOff = spaced.left - spaced.expectedLeft;
        assert(Math.abs(spacedOff) <= 1,
          `Prefix suggestion: the ghost starts ${(spacedOff / spaced.cellWidth).toFixed(2)} cells `
          + `from the cursor cell at column ${spaced.cursorX} after 'sudo '`);
        await sendKeys(browser, "system");
        await waitForGhost(browser, "ctl", "Prefix suggestion");
        await sendKeys(browser, "\uE004");
        await sendKeys(browser, "\uE007");
        const expected = [...Buffer.from("sudo systemctl\r")];
        const actual = await waitForBytes(browser, expected.length, "Prefix suggestion");
        assertBytes(actual, expected,
          "Prefix suggestion: expected 'sudo systemctl' and Enter at the mock");
        await waitForTerminal(browser, "sudo systemctl");
        const seen = countOccurrences(await terminalText(browser), "sudo systemctl");
        assert.equal(seen, 1,
          `Prefix suggestion: expected 'sudo systemctl' in the terminal exactly once, saw ${seen}`);
      },
    },
    {
      name: "dropdown-click",
      async run(browser, dataDir) {
        await launchAndConnect(browser, dataDir);
        await enableSuggestions(browser);
        // Seven bundled commands match a single `s`, ordered by name, so row 1
        // is `sed`; clicking it must send only the remainder after the typed
        // letter.
        await sendKeys(browser, "s");
        await waitFor(browser, () => document.querySelectorAll(".suggestion-item").length > 1,
          "Dropdown click: expected the dropdown to list at least two 's' commands");
        const rowName = await browser.execute(() =>
          document.querySelector('.suggestion-item[data-index="1"] .suggestion-name')?.textContent ?? null);
        assert.equal(rowName, "sed",
          `Dropdown click: row 1 is ${JSON.stringify(rowName)}, expected 'sed'`);
        // `actOn` dispatches a synthetic click, which a row the pointer cannot
        // reach (inside a clipped overlay, or under `pointer-events: none`)
        // would still accept. Hit-test the row's centre first so the click below
        // proves a pointer can get there.
        const reach = await hitTestCentre(browser, '.suggestion-item[data-index="1"]');
        assert(!reach.missing && reach.onScreen && reach.found && reach.self,
          reach.missing
            ? "Dropdown click: row 1 was gone before the pointer reachability check"
            : `Dropdown click: row 1 is not reachable by the pointer at ${reach.point} `
              + `(on screen: ${reach.onScreen}, hit ${reach.hit})`);
        await actOn(browser, '.suggestion-item[data-index="1"]', { action: "click" });
        await waitFor(browser, () => {
          const dropdown = document.querySelector(".suggestion-dropdown");
          return !dropdown || getComputedStyle(dropdown).display === "none";
        }, "Dropdown click: clicking row 1 left the dropdown open");
        await sendKeys(browser, "\uE007");
        const expected = [...Buffer.from("sed\r")];
        const actual = await waitForBytes(browser, expected.length, "Dropdown click");
        assertBytes(actual, expected, "Dropdown click: expected 'sed' and Enter at the mock");
        await waitForTerminal(browser, "sed");
        const seen = countOccurrences(await terminalText(browser), "sed");
        assert.equal(seen, 1,
          `Dropdown click: expected 'sed' in the terminal exactly once, saw ${seen}`);
      },
    },
    {
      name: "tab-passthrough",
      async run(browser, dataDir) {
        await launchAndConnect(browser, dataDir);
        await sendKeys(browser, "zzzz");
        await sendKeys(browser, "\uE004");
        const expected = [...Buffer.from("zzzz\t")];
        const actual = await waitForBytes(browser, expected.length, "Tab passthrough");
        assertBytes(actual, expected, "Tab passthrough: expected 0x09 at mock with no ghost suggestion");
      },
    },
    {
      name: "auth-reject-cancel",
      async run(browser, dataDir) {
        await createAndConnect(browser, dataDir, { rejectAuth: true, interactiveAuth: true });
        await waitForTerminal(browser, "Password:");
        await sendKeys(browser, "wrong-secret");
        await sendKeys(browser, "\uE007");
        await browser.waitUntil(async () => browser.execute(() => {
          const element = document.querySelector(".tv-overlay-error");
          if (!element) return false;
          const style = getComputedStyle(element);
          return style.display !== "none" && style.visibility !== "hidden"
            && element.getClientRects().length > 0;
        }), {
          timeout: 20_000,
          interval: 100,
          timeoutMsg: "Rejected auth: failure recovery message did not appear",
        });
        const errorText = await browser.execute(() =>
          document.querySelector(".tv-overlay-error")?.innerText ?? "");
        assert.match(
          errorText,
          /Authentication failed|Connection dropped during setup/i,
          "Rejected auth: expected a clear recovery error",
        );
        await actOn(browser, ".tv-overlay-back");
        await waitForSessionCleanup(browser, "Rejected auth");
        assert.equal(
          await browser.execute(() =>
            document.querySelectorAll('.session-tab[data-status="connected"]').length),
          0,
          "Rejected auth: a failed attempt must not leave a tab reporting connected",
        );
      },
    },
    {
      // The default mock persona is a Tailscale-style check-mode gateway: it
      // prints a login URL during authentication. A server-supplied URL is a
      // phishing surface, so the app must surface it and wait for a click.
      name: "browser-auth-url",
      async run(browser, dataDir) {
        await createAndConnect(browser, dataDir);
        await waitForConnection(browser);

        // Prove the browser-auth path actually ran, so the zero below is not
        // a vacuous pass on a host that never emitted a URL. The expected value
        // comes from the mock host itself, so the fixture has one definition
        // rather than a copy in this driver. Compare parsed URLs rather than
        // substrings: an exact match proves the app received the mock's URL,
        // not a longer URL that embeds it. Every emission site the connection
        // reaches records its own entry, so the count is not fixed; requiring
        // every recorded URL to match catches a single stale site, which a
        // "some URL matched" check would let through.
        const expected = new URL(await invoke(browser, "test_smoke_mock_auth_url")).href;
        const urls = await invoke(browser, "test_smoke_auth_urls");
        assert(
          urls.length > 0,
          `Auth URL: the mock host emitted no login URL (expected ${expected})`,
        );
        const mismatched = urls.filter((u) => {
          try {
            return new URL(u).href !== expected;
          } catch {
            return true;
          }
        });
        assert.deepStrictEqual(
          mismatched,
          [],
          `Auth URL: the mock host emitted a login URL that differs from its own fixture (expected ${expected}, mismatched ${JSON.stringify(mismatched)}, surfaced ${JSON.stringify(urls)})`,
        );

        // The recording above happens before the IPC emit, so on its own it
        // cannot prove the frontend rendered anything. Check the overlay the
        // URL is meant to drive: the stage text names the login step, and the
        // button exists for the user to click.
        const surface = await browser.execute(() => ({
          stage: document.querySelector(".tv-overlay-stage")?.textContent?.trim() ?? "",
          button: document.querySelector(".tv-overlay-actions .tv-open-auth")?.textContent?.trim() ?? "",
        }));
        assert.match(
          surface.stage,
          /Authentication required/i,
          `Auth URL: the auth overlay never showed the login prompt (stage: ${JSON.stringify(surface.stage)})`,
        );
        assert.equal(
          surface.button,
          "Open login page",
          "Auth URL: the auth overlay never rendered the login button",
        );

        const opened = await invoke(browser, "test_smoke_open_url_calls");
        assert.equal(
          opened,
          0,
          `Auth URL: the app opened the login URL without a user click (${opened} launch(es))`,
        );

        // Prove the counter tracks the real launch path, so the zero above
        // cannot be a dead seam: click the button the user would click. A DOM
        // click rather than a WebDriver one — the overlay is hidden once the
        // session connects.
        await browser.execute(() => document.querySelector(".tv-open-auth")?.click());
        // This wait proves only that a launch happened: a click that launches
        // twice satisfies it too, so exactness is judged by the count below.
        await browser.waitUntil(
          async () => (await invoke(browser, "test_smoke_open_url_calls")) >= 1,
          {
            timeout: 5_000,
            interval: 100,
            timeoutMsg: "Auth URL: clicking the login button did not register a launch",
          },
        );
        // A duplicate launch issued by the same click lands right after the
        // first, possibly between the wait above and the read below. One fixed
        // settle window makes it visible before the count is judged. 300 ms is
        // a judgement call: the duplicate is issued synchronously inside the
        // click handler, so it beats any window; a later scheduled launch
        // would not, and this assertion does not claim to catch one.
        await pause(300);
        const launched = await invoke(browser, "test_smoke_open_url_calls");
        assert.equal(
          launched,
          1,
          `Auth URL: one click must launch the login URL exactly once (launched ${launched} time(s))`,
        );
      },
    },
    {
      name: "user-disconnect",
      async run(browser, dataDir) {
        const host = await launchAndConnect(browser, dataDir);
        await actOn(browser, ".session-tab-close");
        await browser.waitUntil(async () => browser.execute(() => [...document.querySelectorAll("button")]
          .some((button) => button.textContent?.trim() === "Close session")), {
          timeout: 5_000,
          interval: 100,
          timeoutMsg: "User disconnect: confirmation dialog did not appear",
        });
        await browser.execute(() => [...document.querySelectorAll("button")]
          .find((button) => button.textContent?.trim() === "Close session")
          ?.click());
        await waitForSessionCleanup(browser, "User disconnect");
        await browser.waitUntil(async () => invoke(browser, "test_smoke_client_closed"), {
          timeout: 5_000,
          interval: 100,
          timeoutMsg: "User disconnect: mock host did not observe the SSH connection close",
        });
        // isDisplayed()'s semantics: a rendered box that is neither
        // display:none nor visibility:hidden, which getClientRects() alone
        // would accept.
        assert(await browser.execute((sel) => {
          const element = document.querySelector(sel);
          if (!element || element.getClientRects().length === 0) return false;
          const style = getComputedStyle(element);
          return style.display !== "none" && style.visibility !== "hidden";
        }, `.hs-host-item[data-host-id="${host.id}"]`));
      },
    },
    {
      name: "server-disconnect",
      async run(browser, dataDir) {
        await launchAndConnect(browser, dataDir);
        await sendKeys(browser, "disconnect");
        await sendKeys(browser, "\uE007");
        try {
          await waitForHostList(browser, "Server disconnect");
        } catch (error) {
          const received = await readBytes(browser).catch(() => []);
          throw new Error(
            `${error.message}; mock received ${received.length} bytes ${escapeBytes(received)}; `
            + `state ${JSON.stringify(await inputState(browser))}; terminal text `
            + `${JSON.stringify((await terminalText(browser).catch(() => "")).slice(-400))}`,
          );
        }
        assertBytes(await readBytes(browser), [...Buffer.from("disconnect\r")], "Server disconnect: mock received disconnect command");
      },
    },
    {
      name: "ctrl-w-passthrough",
      async run(browser, dataDir) {
        await launchAndConnect(browser, dataDir);
        await sendKeys(browser, "alpha beta");
        await sendKeys(browser, ["\uE009", "w", "\uE000"]);
        const expected = [...Buffer.from("alpha beta"), 0x17];
        assertBytes(
          await waitForBytes(browser, expected.length, "Ctrl+W passthrough"),
          expected,
          "Ctrl+W passthrough: expected byte 0x17 at mock",
        );
      },
    },
    {
      name: "interactive-suppression",
      async run(browser, dataDir) {
        await launchAndConnect(browser, dataDir);
        await enableSuggestions(browser);
        await actOn(browser, ".tv-panel-btn");
        await waitFor(
          browser,
          () => document.querySelector(".tv-panel-btn")?.getAttribute("aria-expanded") === "true",
          "Interactive suppression: the side panel did not open",
        );

        // A surface is "showing" only when it is a box the user can see; text
        // and geometry survive a `visibility: hidden` or a collapsed box.
        const visible = () => browser.execute(() => {
          const shown = (el) => {
            if (!el) return false;
            const style = getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return style.display !== "none"
              && style.visibility === "visible"
              && el.getClientRects().length > 0
              && rect.width > 0
              && rect.height > 0;
          };
          return {
            ghost: shown(document.querySelector(".ghost-text")),
            dropdown: shown(document.querySelector(".suggestion-dropdown")),
            entries: !!document.querySelector(".sb-content .cmd-name"),
          };
        });
        const assertSuppressed = async (label) => {
          const state = await visible();
          assert(!state.ghost, `${label}: ghost text is still showing`);
          assert(!state.dropdown, `${label}: the dropdown is still open`);
          assert(!state.entries, `${label}: the side panel still lists a command`);
          const panel = await browser.execute(() =>
            document.querySelector(".sb-content")?.textContent ?? "");
          assert.match(panel, /Start typing to see suggestions/,
            `${label}: the side panel did not return to its placeholder`);
        };
        // Enter accepts a highlighted row, so dismiss the list before
        // submitting a command that opened one. `pager` matches no command,
        // so its Enter must not be preceded by an Escape (that would be sent
        // to the remote and swallowed with the Enter).
        const submit = async (text) => {
          await sendKeys(browser, text);
          await pause(120);
          if ((await visible()).dropdown) await sendKeys(browser, "\uE00C");
          await sendKeys(browser, "\uE007");
        };

        // Seed a visible suggestion so the panel holds a detail, not the
        // placeholder the suppression assertion looks for.
        await sendKeys(browser, "ip r");
        await waitForGhost(browser, "oute", "Interactive suppression");
        if ((await visible()).dropdown) await sendKeys(browser, "\uE00C");
        await sendKeys(browser, "\uE007");
        await waitForTerminal(browser, "10.0.0.1", "Interactive suppression: the seed command did not run");

        // Pager: the footer has no prompt, so the rendered-line sampler must
        // arm suppression before Space advances it.
        await submit("pager");
        await waitForTerminal(browser, "--More--", "Interactive suppression: the pager footer never rendered");
        await waitFor(
          browser,
          () => (document.querySelector(".sb-content")?.textContent ?? "").includes("Start typing"),
          "Interactive suppression: the side panel did not return to its placeholder at --More--",
        );
        await assertSuppressed("Interactive suppression at --More--");

        const pagerBytes = [...Buffer.from("ip r\rpager\r"), 0x20];
        await sendKeys(browser, " ");
        assertBytes(
          await waitForBytes(browser, pagerBytes.length, "Interactive suppression: pager Space"),
          pagerBytes,
          "Interactive suppression: Space reached the pager exactly once",
        );
        await waitForTerminal(browser, "PAGE 2", "Interactive suppression: the pager did not advance");
        await assertSuppressed("Interactive suppression after the pager advanced");

        // The prompt idle tick clears the pager 200 ms after the last byte.
        await pause(300);
        await sendKeys(browser, "ip r");
        await waitForGhost(browser, "oute", "Interactive suppression: suggestions did not return after the pager");
        if ((await visible()).dropdown) await sendKeys(browser, "\uE00C");
        await sendKeys(browser, "\uE007");
        await waitForTerminal(browser, "10.0.0.1", "Interactive suppression: the recovery command did not run");

        // Full screen: the mock's `top` enters the alternate buffer, so the
        // gate follows xterm's own buffer transition rather than a stub.
        await submit("top");
        await waitForTerminal(browser, "top - 0s", "Interactive suppression: top did not start");
        await waitFor(
          browser,
          () => (document.querySelector(".sb-content")?.textContent ?? "").includes("Start typing"),
          "Interactive suppression: the side panel did not return to its placeholder inside top",
        );
        await assertSuppressed("Interactive suppression inside top");

        await sendKeys(browser, "abc");
        await pause(200);
        await assertSuppressed("Interactive suppression while typing inside top");

        await sendKeys(browser, "q");
        await waitForTerminal(browser, "user@host:~$", "Interactive suppression: top did not exit to a prompt");
        await pause(300);
        await sendKeys(browser, "ip r");
        await waitForGhost(browser, "oute", "Interactive suppression: suggestions did not return after top");

        const expected = [...Buffer.from("ip r\rpager\r ip r\rtop\rabcqip r")];
        assertBytes(
          await waitForBytes(browser, expected.length, "Interactive suppression: final bytes"),
          expected,
          "Interactive suppression: expected both commands, the pager key, and the full-screen keys",
        );
      },
    },
    {
      name: "duplicate-session",
      async run(browser, dataDir) {
        // Session logging is opt-in; turn it on so the two sessions each
        // produce their own log file for the same host:port.
        await invoke(browser, "set_session_logging", { enabled: true });
        const host = await createAndConnect(browser, dataDir);
        await waitForConnection(browser);

        // window.__comndTerminal only tracks the newest terminal, so read each
        // tab's rendered rows and ghost text from its own wrapper.
        const wrapperState = () => browser.execute(() =>
          [...document.querySelectorAll(".session-tab-wrapper")].map((wrapper) => {
            const ghost = wrapper.querySelector(".ghost-text");
            return {
              visible: wrapper.style.display !== "none",
              text: wrapper.querySelector(".xterm-rows")?.textContent ?? "",
              ghost: ghost && getComputedStyle(ghost).display !== "none" ? ghost.textContent : null,
            };
          }));
        const tabLabels = () => browser.execute(() =>
          [...document.querySelectorAll(".session-tab-label")].map((el) => el.textContent));
        const tabCount = () =>
          browser.execute(() => document.querySelectorAll(".session-tab").length);

        // Second connect to the same host via the nav panel row. The row's
        // dblclick handler is the pointer connect path; dispatch it directly
        // because a real double-click lands on the drag-source button inside
        // the row and can be swallowed by the drag threshold.
        const reconnect = () => browser.execute((id) => {
          document
            .querySelector(`.nav-host-row[data-host-id="${id}"]`)
            ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
        }, host.id);

        assert.equal(await tabCount(), 1, "Duplicate session: expected one tab after the first connect");

        // Keyboard path: the nav row's button is the tab stop, Enter connects,
        // and the dialog must trap focus and hand it back to that button.
        await browser.execute((id) => {
          document.querySelector(`.nav-host-row[data-host-id="${id}"] > .nav-item`)?.focus();
        }, host.id);
        await browser.keys("\uE007");
        await browser.waitUntil(
          async () => browser.execute(() => !!document.querySelector(".duplicate-session-dialog")),
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "Duplicate session: the already-connected dialog did not appear",
          },
        );
        assert.equal(
          (await browser.execute(() =>
            document.querySelector("#duplicate-session-title")?.innerText ?? "")).trim(),
          `${host.display_name} is already connected`,
          "Duplicate session: dialog title must name the device",
        );
        assert(
          await browser.execute(() =>
            document.activeElement?.classList.contains("duplicate-session-new")),
          "Duplicate session: focus must start on the primary action",
        );
        assert.equal(
          await browser.execute(() => document.querySelectorAll(".duplicate-session-dialog").length),
          1,
          "Duplicate session: the second connect must open exactly one dialog",
        );

        // Tab and Shift+Tab stay inside the dialog, the dialog is named, and
        // its tab stops are exactly the four controls it renders.
        await assertModalTrap(browser, ".modal-panel", "Duplicate session", {
          expectedControls: [
            "input.duplicate-session-remember",
            "button.duplicate-session-cancel.btn-text",
            "button.duplicate-session-focus.btn-text",
            "button.duplicate-session-new.btn-primary",
          ],
        });

        // Escape cancels: no second session, no tab switch. A W3C key action
        // reaches the focused dialog button; the dialog shell dismisses on the
        // window capture listener.
        await pressEscape(browser);
        await browser.waitUntil(
          async () => browser.execute(() => !document.querySelector(".duplicate-session-dialog")),
          {
            timeout: 5_000,
            interval: 100,
            timeoutMsg: "Duplicate session: Escape did not dismiss the dialog",
          },
        );
        assert.equal(await tabCount(), 1, "Duplicate session: Escape must not open a session");
        assert(
          await browser.execute((id) => {
            const button = document.querySelector(`.nav-host-row[data-host-id="${id}"] > .nav-item`);
            return !!button && document.activeElement === button;
          }, host.id),
          "Duplicate session: closing the dialog must restore focus to the nav row that opened it",
        );

        // "Open another session" creates an independent second session.
        await reconnect();
        await actOn(browser, ".duplicate-session-new");
        await browser.waitUntil(async () => (await tabCount()) === 2, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Duplicate session: expected two tabs after 'Open another session'",
        });
        assert.deepEqual(
          await tabLabels(),
          [host.display_name, host.display_name],
          "Duplicate session: both tabs must show the same host name with no suffix",
        );
        await browser.waitUntil(async () => browser.execute(() =>
          document.querySelectorAll('.session-tab[data-status="connected"]').length === 2), {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Duplicate session: both sessions did not reach the connected state",
        });

        // The status-bar count opens a list of live sessions. Both sessions
        // go to the same device, so the device is a submenu trigger and the
        // nested rows reuse the tab bar's duplicate-session labels.
        await actOn(browser, ".sb-sessions");
        await waitForSelector(browser, "#session-menu",
          "Duplicate session: the status-bar session list did not open");
        // Opening selects nothing: no row has focus and no submenu is shown
        // until the device row is hovered or activated.
        const opened = await browser.execute(() => ({
          expanded: document.querySelector(".session-menu-trigger")?.getAttribute("aria-expanded"),
          rowFocused: !!document.activeElement?.closest(
            ".session-menu-item, .session-menu-trigger",
          ),
        }));
        assert.equal(
          opened.expanded,
          "false",
          "Duplicate session: a submenu must not open on its own",
        );
        assert.equal(
          opened.rowFocused,
          false,
          "Duplicate session: opening the list must not pre-select a row",
        );

        // Activating the device row opens its submenu and lists the sessions.
        await actOn(browser, ".session-menu-trigger");
        const sessionMenu = await browser.execute(() => ({
          group: document.querySelector(".session-menu-trigger .session-menu-label")?.textContent ?? "",
          rows: [...document.querySelectorAll(".session-menu-submenu .session-menu-item")]
            .map((row) => ({
              label: row.querySelector(".session-menu-label")?.textContent ?? "",
              accessible: row.getAttribute("aria-label") ?? "",
              state: row.querySelector(".session-menu-state")?.textContent ?? "",
            })),
          expanded: document.querySelector(".session-menu-trigger")?.getAttribute("aria-expanded"),
        }));
        assert.equal(
          sessionMenu.group,
          host.display_name,
          `Duplicate session: the session list should group under the device, saw ${JSON.stringify(sessionMenu)}`,
        );
        // Visible rows stay clean: device name only, no state or suffix.
        assert.deepEqual(
          sessionMenu.rows.map((row) => row.label),
          [host.display_name, host.display_name],
          `Duplicate session: wrong nested session rows ${JSON.stringify(sessionMenu.rows)}`,
        );
        assert.deepEqual(
          sessionMenu.rows.map((row) => row.state),
          ["", ""],
          "Duplicate session: connected sessions must not paint a state label",
        );
        // The tab bar's duplicate wording still reaches assistive technology.
        assert(
          sessionMenu.rows[0].accessible.includes(`${host.display_name}, session 1 of 2`)
            && sessionMenu.rows[1].accessible.includes(`${host.display_name}, session 2 of 2`),
          `Duplicate session: accessible labels lost their position ${JSON.stringify(sessionMenu.rows)}`,
        );
        assert.equal(
          sessionMenu.expanded,
          "true",
          "Duplicate session: activating the device row should open its submenu",
        );

        // Choosing the first session switches to it; the second one was active.
        await actOn(browser, ".session-menu-submenu .session-menu-item", { index: 0 });
        await browser.waitUntil(async () => (await wrapperState())[0]?.visible === true, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Duplicate session: choosing a session in the status-bar list did not switch tabs",
        });
        assert.equal(
          await browser.execute(() => !!document.querySelector("#session-menu")),
          false,
          "Duplicate session: choosing a session should close the status-bar list",
        );

        // The menu switched to the first session; the rest of the scenario
        // (per-session suggestions, then closing the newest tab) assumes the
        // second one is active again.
        await actOn(browser, ".session-tab", { index: 1 });
        await browser.waitUntil(async () => (await wrapperState())[1]?.visible === true, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Duplicate session: restoring the newest session as the active tab failed",
        });

        // Same host:port, two sessions, two log files with distinct ids.
        const logDir = path.join(dataDir, "session-logs");
        await browser.waitUntil(async () =>
          existsSync(logDir) && readdirSync(logDir).length >= 2, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Duplicate session: expected one session log per live session",
        });
        const logNames = readdirSync(logDir);
        assert.equal(
          logNames.length,
          2,
          `Duplicate session: expected 2 session logs, saw ${logNames.join(", ")}`,
        );
        const sessionIds = logNames.map((name) => name.replace(/\.log$/, "").split("_").pop());
        assert.notEqual(
          sessionIds[0],
          sessionIds[1],
          "Duplicate session: the two sessions must log under distinct session ids",
        );

        // Suggestion state is per session: typing in the new tab must not
        // reach the other session's ghost text or terminal.
        await enableSuggestions(browser);
        await sendKeys(browser, "ip r", { visibleOnly: true });
        await browser.waitUntil(async () => {
          const state = await wrapperState();
          return state[1]?.visible === true && state[1]?.ghost === "oute";
        }, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Duplicate session: expected the new session to show its own ghost suggestion",
        });
        const typed = await wrapperState();
        assert.equal(
          typed[0].ghost,
          null,
          "Duplicate session: the first session must keep its own (empty) suggestion state",
        );
        assert(
          !typed[0].text.includes("ip r"),
          "Duplicate session: input must not leak into the other session",
        );

        // Switching tabs keeps each session's own suggestion state.
        await actOn(browser, ".session-tab");
        const switched = await wrapperState();
        assert.equal(switched[0].visible, true, "Duplicate session: the first tab should now be visible");
        assert.equal(
          switched[0].ghost,
          null,
          "Duplicate session: switching tabs must not copy suggestion state",
        );
        assert.equal(
          switched[1].ghost,
          "oute",
          "Duplicate session: the other session keeps its own suggestion",
        );

        // Closing one session leaves the other responsive.
        await actOn(browser, ".session-tab-close", { index: 1 });
        await browser.execute(() => [...document.querySelectorAll("button")]
          .find((button) => button.textContent?.trim() === "Close session")
          ?.click());
        await browser.waitUntil(async () => (await tabCount()) === 1, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Duplicate session: closing one tab did not leave exactly one session",
        });
        await sendKeys(browser, "alive", { visibleOnly: true });
        await browser.waitUntil(async () => {
          const state = await wrapperState();
          return state.length === 1 && state[0].text.includes("alive");
        }, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Duplicate session: the surviving session stopped responding after the other closed",
        });
        const status = await browser.execute(() =>
          document.querySelector(".sb-sessions")?.textContent?.trim() ?? "");
        assert(
          status.includes("1 session"),
          `Duplicate session: status bar should report one session, saw ${status}`,
        );
      },
    },
    {
      name: "keyboard-focus",
      async run(browser, dataDir) {
        await installSmokeHelpers(browser);
        // Both mocks: the loopback NetBox device is connectable through the SSH
        // mock, so this scenario can prove the real NetBox tab, not a stub.
        await installNetboxTabHost(browser);
        const host = await createHost(browser, { display_name: "Keyboard focus host" });
        // The connections view lists recent sessions, so the host has to have
        // been used once to appear in it (as createAndConnect does).
        await invoke(browser, "touch_host", { id: host.id });
        await browser.refresh();
        await waitForSelector(browser, ".hs-host-list", "Keyboard focus: the host list did not render");
        await waitForSelector(browser, `.hs-host-item[data-host-id="${host.id}"]`,
          "Keyboard focus: the host row did not become visible", { visible: true });
        await installSmokeHelpers(browser);

        // The NetBox tab first: `--mutation=focus` must fail on these tab
        // assertions, and a failure here cannot be masked by a later check.
        await connectNetboxTabHost(browser);
        await assertNetboxDeviceTab(browser);

        // Back to the connection manager for the rest of the walk. The live
        // NetBox session stays with the backend until teardown.
        await browser.refresh();
        await waitForSelector(browser, ".hs-host-list", "Keyboard focus: the host list did not return");
        await installSmokeHelpers(browser);

        // Connection manager: every tab stop is named and draws a focus ring,
        // and the two controls a keyboard user needs are in the tab order.
        const manager = (await tabWalk(browser, 30)).stops;
        assert(
          manager.length >= 6,
          `Keyboard focus: the connection manager exposed only ${manager.length} tab stops `
          + `(${JSON.stringify(manager.map(stopLabel))})`,
        );
        for (const stop of manager) {
          assertNamed(stop, "Keyboard focus");
          assertFocusVisible(stop, "Keyboard focus");
        }
        const managerNames = manager.map((stop) => stop.name);
        for (const required of ["Settings", "Keyboard focus host"]) {
          assert(
            managerNames.some((name) => name.includes(required)),
            `Keyboard focus: ${JSON.stringify(required)} is not reachable with Tab; `
            + `tab order was ${JSON.stringify(managerNames)}`,
          );
        }
        assert.deepEqual(await browser.execute(() => window.__comndSmoke.unnamed("body")), [],
          "Keyboard focus: the connection manager has unnamed controls");
        // The nav panel is a roving tabindex group: Tab reaches one item and
        // the arrows move between them, so a Tab walk alone cannot prove the
        // rest of the panel is reachable.
        await assertRovingGroup(browser, {
          group: ".nav-panel",
          item: ".nav-section-header, .nav-item",
          label: "Keyboard focus: nav panel",
        });

        // Settings: reached by activating the focused title-bar button with
        // Enter, which is the keyboard path a user takes.
        await browser.execute(() => document.querySelector("#nav-settings")?.focus());
        await browser.keys("\uE007");
        await browser.waitUntil(
          async () => browser.execute(() => !!document.querySelector(".settings-nav-item")),
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "Keyboard focus: Enter did not open settings" },
        );
        const settings = (await tabWalk(browser, 40)).stops;
        assert(
          settings.length >= 6,
          `Keyboard focus: settings exposed only ${settings.length} tab stops`,
        );
        for (const stop of settings) {
          assertNamed(stop, "Keyboard focus");
          assertFocusVisible(stop, "Keyboard focus");
        }
        assert.deepEqual(await browser.execute(() => window.__comndSmoke.unnamed("body")), [],
          "Keyboard focus: settings has unnamed controls");
        await assertRovingGroup(browser, {
          group: ".settings-nav",
          item: ".settings-nav-item",
          label: "Keyboard focus: settings nav",
        });

        // KB import is an embedded tab panel rather than a modal (approved
        // deviation: reachability and names only, no trap to assert).
        await openNavSection(browser, "kb");
        await actOn(browser, '.nav-item[data-sub-id="import"]');
        await waitForSelector(browser, "#import-mode-url", "Keyboard focus: the KB import panel did not render");
        const importPanel = (await tabWalk(browser, 40)).stops;
        assert(
          importPanel.some((stop) => stop.id === "import-mode-text"),
          `Keyboard focus: the KB import panel is not reachable with Tab; saw `
          + `${JSON.stringify(importPanel.map((stop) => stop.id || stop.tag))}`,
        );
        for (const stop of importPanel) {
          assertNamed(stop, "Keyboard focus");
          assertFocusVisible(stop, "Keyboard focus");
        }
        assert.deepEqual(await browser.execute(() => window.__comndSmoke.unnamed("body")), [],
          "Keyboard focus: the KB import panel has unnamed controls");

        // Replay save is a real modal: focus starts inside, Tab and Shift+Tab
        // stay inside, and Escape returns focus to the button that opened it.
        await openNavSection(browser, "replay");
        await actOn(browser, '.nav-item[data-sub-id="manage"]');
        await waitFor(browser, () => !!document.querySelector(".rsm-add"),
          "Keyboard focus: the replay command list did not render");
        await browser.execute(() => document.querySelector(".rsm-add")?.focus());
        await browser.keys("\uE007");
        await waitForSelector(browser, "#rsv-title", "Keyboard focus: the replay save dialog did not render");
        assert(
          await browser.execute(() => document.querySelector("#rsv-text") === document.activeElement),
          "Keyboard focus: the replay dialog must put initial focus in the command field",
        );
        await assertModalTrap(browser, ".modal-panel", "Keyboard focus", {
          expectedControls: [
            "textarea#rsv-text.form-input",
            "select#rsv-platform.form-input",
            "button#rsv-cancel.btn-text",
            "button#rsv-save.btn-primary",
          ],
        });
        await pressEscape(browser);
        await browser.waitUntil(
          async () => browser.execute(() => !document.querySelector(".modal-panel")),
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "Keyboard focus: Escape did not close the replay dialog" },
        );
        assert(
          await browser.execute(() => document.activeElement?.classList.contains("rsm-add") ?? false),
          "Keyboard focus: closing the replay dialog must restore focus to the button that opened it",
        );
      },
    },
    {
      name: "netbox-device-sections",
      async run(browser) {
        await installSmokeHelpers(browser);
        const { sshPort } = await installNetboxTabHost(browser);
        // One Comnd host, matched only by the unique display name of peer 203.
        // Neither peer primary IP belongs to a host, so the IP pass cannot match
        // the NetBox host or this one: the result does not depend on the order
        // the backend returns hosts in. The first session is closed before the
        // second Connect so the duplicate-session prompt cannot interfere.
        const nameHost = await createHost(browser, {
          display_name: "peer-by-name",
          hostname: "127.0.0.1",
          port: sshPort,
        });
        // The sync and the host save ran through IPC, so reload to give the
        // host screen the materialized NetBox host and the user host.
        await browser.refresh();
        await installSmokeHelpers(browser);

        await connectNetboxTabHost(browser);
        await browser.execute(() => document.querySelector(".tv-panel-btn")?.focus());
        await browser.keys("\uE007");
        await waitFor(browser, () => {
          const panel = document.querySelector("#tv-sidebar");
          return !!panel && panel.getClientRects().length > 0 && !panel.classList.contains("hidden");
        }, "NetBox sections: the side panel did not open");
        await actOn(browser, ".sb-toggle-netbox");
        await browser.waitUntil(
          async () => browser.execute(() => {
            const name = document.querySelector(".nbd-name")?.textContent ?? "";
            return name === "tab-device"
              && document.querySelectorAll(".nbd-vlan-group").length === 2
              && document.querySelectorAll(".nbd-peer").length === 3;
          }),
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "NetBox sections: the phase 2 sections did not render" },
        );

        const sections = await browser.execute(() => ({
          groups: [...document.querySelectorAll(".nbd-vlan-group")].map((group) => ({
            name: group.querySelector(".nbd-vlan-group-name")?.textContent ?? "",
            vlans: [...group.querySelectorAll(".nbd-vlan")].map((vlan) => [
              vlan.querySelector(".nbd-vlan-vid")?.textContent ?? "",
              vlan.querySelector(".nbd-vlan-name")?.textContent ?? "",
            ]),
          })),
          subnets: [...document.querySelectorAll(".nbd-subnet-prefix")]
            .map((prefix) => prefix.textContent ?? ""),
          peers: [...document.querySelectorAll(".nbd-peer")].map((peer) => ({
            name: peer.querySelector(".nbd-peer-name")?.textContent ?? "",
            connect: !!peer.querySelector(".nbd-connect"),
          })),
          text: document.querySelector(".sb-content")?.textContent ?? "",
        }));
        assert.deepEqual(
          sections.groups.map((group) => group.name),
          ["DC1", "DC1-MGMT"],
          `NetBox sections: wrong VLAN groups ${JSON.stringify(sections.groups)}`,
        );
        assert.deepEqual(sections.groups[0].vlans, [["10", "users"], ["20", "voice"]]);
        assert.deepEqual(sections.groups[1].vlans, [["100", "mgmt"], ["200", "servers"]]);
        assert.deepEqual(
          sections.subnets,
          ["10.0.0.0/24", "10.0.20.0/24", "2001:db8::/32"],
          `NetBox sections: wrong subnet union ${JSON.stringify(sections.subnets)}`,
        );
        assert.deepEqual(
          sections.peers,
          [
            { name: "peer-by-name", connect: true },
            { name: "peer-switch", connect: false },
            { name: "unmatched-peer", connect: false },
          ],
          `NetBox sections: wrong peer rows ${JSON.stringify(sections.peers)}`,
        );
        assert.equal(
          await browser.execute(() => document.querySelectorAll(".nbd-connect").length),
          1,
          "NetBox sections: only the name-matched peer should offer Connect",
        );
        assert(
          !sections.text.includes("sibling-only") && !sections.text.includes("999"),
          "NetBox sections: a virtual-chassis sibling's VLAN leaked into the device",
        );

        // Docked Connect: peer 203 resolves to the only host by display name.
        await actOn(browser, '.nbd-peer[data-peer-id="203"] .nbd-connect');
        await waitForActiveConnection(browser, "NetBox sections (docked Connect)");
        await browser.waitUntil(
          async () => browser.execute(() =>
            (document.querySelector(".sb-sessions")?.textContent ?? "").includes("2 sessions")),
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "NetBox sections: the docked Connect did not open a second session" },
        );

        // Close the session before the second Connect: a live session on the
        // matched host is what would open the duplicate-session prompt.
        await actOn(browser, `.session-tab[data-host-id="${nameHost.id}"] .session-tab-close`);
        await actOn(browser, ".confirm-ok");
        await browser.waitUntil(
          async () => browser.execute(() =>
            (document.querySelector(".sb-sessions")?.textContent ?? "").includes("1 session")),
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "NetBox sections: closing the docked session did not return to one session" },
        );

        // The NetBox session is active again; reselect its tab and Connect
        // from the undocked window. The panel follows the active session.
        await waitForActiveConnection(browser, "NetBox sections (back to the NetBox session)");
        await actOn(browser, ".sb-toggle-netbox");
        await panelShortcut(browser);
        const panelTarget = await switchToWindow(browser, "panel",
          "NetBox sections: the undocked panel window never became scriptable");
        await waitFor(browser, () => !!document.querySelector(".nbd-peer"),
          "NetBox sections: the undocked window did not render the peers");
        assert.equal(
          await browser.execute(() => document.querySelectorAll(".nbd-vlan-group").length),
          2,
          "NetBox sections: the undocked window rendered different sections",
        );
        await actOn(browser, '.nbd-peer[data-peer-id="203"] .nbd-connect');
        await browser.switchToWindow(panelTarget.previous);
        await waitForActiveConnection(browser, "NetBox sections (undocked Connect)");
        await browser.waitUntil(
          async () => browser.execute(() =>
            (document.querySelector(".sb-sessions")?.textContent ?? "").includes("2 sessions")),
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "NetBox sections: the undocked Connect did not open a second session" },
        );

        // Leave the app docked for teardown.
        await panelShortcut(browser);
        await waitForNoWindow(browser, "panel",
          "NetBox sections: the final dock did not close the panel window");
        await waitForWindowCount(browser, 1,
          "NetBox sections: the final dock left an extra window behind");
      },
    },
    {
      name: "terminal-focus-and-sidebar",
      async run(browser, dataDir) {
        await installSmokeHelpers(browser);
        await launchAndConnect(browser, dataDir);
        await installSmokeHelpers(browser);

        // Terminal chrome is reachable and visibly focused. The walk steps over
        // the search input and the terminal's own Tab handling (both documented
        // interceptors) and keeps going, so the session tab controls are still
        // reached by real Tab presses.
        const chromeWalk = await tabWalk(browser, 40);
        const chrome = chromeWalk.stops;
        assert(
          chrome.some((stop) => String(stop.cls).includes("tv-panel-btn")),
          `Terminal focus: the sidebar toggle is not reachable with Tab; saw `
          + `${JSON.stringify(chrome.map((stop) => stop.cls || stop.tag))}`,
        );
        for (const stop of chrome) {
          assertNamed(stop, "Terminal focus");
          assertFocusVisible(stop, "Terminal focus");
        }

        // Documented exception: the terminal's focus target is xterm's
        // offscreen helper textarea, which cannot draw a ring of its own, so
        // the assertion is that focus lands there and that the pane reports
        // :focus-within, not that a ring is painted around the pane.
        await browser.execute(() => document.querySelector(".xterm-helper-textarea")?.focus());
        const terminalFocus = await browser.execute(() => window.__comndSmoke.active());
        assert(
          terminalFocus.helperTextarea,
          `Terminal focus: typing focus did not land on the terminal input (it is on `
          + `${terminalFocus.tag}${terminalFocus.id ? `#${terminalFocus.id}` : ""})`,
        );
        assert(
          terminalFocus.terminalFocusWithin,
          "Terminal focus: the terminal pane does not report :focus-within",
        );

        const sidebar = () => browser.execute(() => {
          const panel = document.querySelector("#tv-sidebar");
          const toggle = document.querySelector(".tv-panel-btn");
          return {
            expanded: toggle?.getAttribute("aria-expanded") ?? null,
            visible: !!panel && panel.getClientRects().length > 0
              && !panel.classList.contains("hidden"),
          };
        });

        assert.equal((await sidebar()).visible, false, "Terminal focus: the sidebar should start closed");

        // Open by keyboard. Activating the panel button must leave focus on
        // that button, so a keyboard user can operate it a second time.
        await browser.execute(() => document.querySelector(".tv-panel-btn")?.focus());
        await browser.keys("\uE007");
        await browser.waitUntil(async () => {
          const state = await sidebar();
          return state.visible && state.expanded === "true";
        }, { timeout: WAIT_MS, interval: 100, timeoutMsg: "Terminal focus: Enter did not open the sidebar" });
        assert(
          await browser.execute(() => document.activeElement?.classList.contains("tv-panel-btn") ?? false),
          "Terminal focus: activating the panel toggle by keyboard moved focus out of the toggle",
        );

        // With the sidebar open, its own controls are the next tab stops and
        // they are named and visibly focused.
        const panelStops = await tabFrom(browser, 10);
        assert(
          panelStops.some((stop) => String(stop.cls).includes("sb-toggle")),
          `Terminal focus: the open sidebar is not reachable with Tab; saw `
          + `${JSON.stringify(panelStops.map((stop) => stop.cls || stop.tag))}`,
        );
        for (const stop of panelStops) {
          assertNamed(stop, "Terminal focus");
          assertFocusVisible(stop, "Terminal focus");
        }

        // The splitter between terminal and sidebar is a real tab stop while
        // the sidebar is open, so it must be named and visibly focused like
        // any other control. The keyboard walk cannot record it: stepping over
        // the terminal's Tab interceptor focuses the next candidate directly,
        // so the element that jump lands on is never the one a Tab press is
        // observed on. This proves it is focusable and how it looks focused.
        await assertScriptFocusStop(browser, "#tv-sidebar-resizer", "Terminal focus");

        // The session tab is a tab stop of its own, and its ring is drawn
        // through a CSS transition, so it is the case that proves the read is
        // taken after the ring has settled.
        await assertScriptFocusStop(browser, ".session-tab", "Terminal focus");

        // Close by keyboard, from the same toggle.
        await browser.execute(() => document.querySelector(".tv-panel-btn")?.focus());
        await browser.keys("\uE007");
        await browser.waitUntil(async () => {
          const state = await sidebar();
          return !state.visible && state.expanded === "false";
        }, { timeout: WAIT_MS, interval: 100, timeoutMsg: "Terminal focus: Enter did not close the sidebar" });
        assert(
          await browser.execute(() => document.activeElement?.classList.contains("tv-panel-btn") ?? false),
          "Terminal focus: closing the sidebar by keyboard moved focus out of the toggle",
        );

        // Ctrl+W is delete-word in a shell and must never be intercepted by
        // keyboard navigation; ctrl-w-passthrough asserts the bytes, and this
        // asserts the sidebar did not react to the chord.
        await sendKeys(browser, ["\uE009", "w", "\uE000"]);
        assert.equal(
          (await sidebar()).visible,
          false,
          "Terminal focus: Ctrl+W must not toggle the sidebar",
        );

        // Issue #194: the scrollback bound is explicit (never xterm's implicit
        // 1000-line default) and a Settings change reaches the open terminal.
        const scrollback = () => browser.execute(() => window.__comndTerminal?.options.scrollback);
        const initialScrollback = await scrollback();
        assert.equal(initialScrollback, 10_000,
          `Terminal scrollback: expected the 10,000-line default, xterm holds ${initialScrollback}`);

        await openSettings(browser);
        await openSettingsItem(browser, "terminal");
        await waitForSelector(browser, "#terminal-scrollback", "the scrollback setting did not render");
        await setInput(browser, "#terminal-scrollback", "20000");
        await browser.waitUntil(
          async () => (await scrollback()) === 20_000,
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "Terminal scrollback: the Settings change did not reach the open terminal",
          },
        );
        const readout = await browser.execute(() => document.querySelector("#terminal-scrollback")
          ?.closest(".settings-row")?.querySelector(".settings-row-value")?.textContent);
        assert.equal(readout, "20000 lines",
          `Terminal scrollback: the readout did not follow the slider (got ${JSON.stringify(readout)})`);
      },
    },
    {
      // Issue #231: the toolbar and device status bar collapse into the
      // session tab bar. The tab carries the device facts; one controls menu
      // hosts the six former toolbar buttons; the panel button is icon-only.
      name: "terminal-chrome",
      async run(browser, dataDir) {
        await installSmokeHelpers(browser);
        const host = await createAndConnect(browser, dataDir);

        // Tag the tab while it is still connecting. A status transition that
        // rebuilt the bar would replace this node.
        await waitForSelector(browser, ".session-tab", "Terminal chrome: the session tab did not render");
        await browser.execute(() => {
          const tab = document.querySelector(".session-tab");
          window.__chromeProbe = tab;
          if (tab) tab.dataset.probe = "1";
        });

        await waitForConnection(browser);

        // 1. Only the tab bar and the terminal are permanent chrome.
        const chrome = await browser.execute(() => ({
          tabBar: !!document.querySelector(".session-tab-bar"),
          topbar: !!document.querySelector(".tv-topbar"),
          statusbar: !!document.querySelector(".tv-statusbar"),
          probeSurvived: window.__chromeProbe === document.querySelector(".session-tab"),
          liveRole: document.querySelector(".tv-live-status")?.getAttribute("role"),
          liveText: document.querySelector(".tv-live-status")?.textContent ?? "",
        }));
        assert(chrome.tabBar, "Terminal chrome: the session tab bar did not render");
        assert.equal(chrome.topbar, false, "Terminal chrome: .tv-topbar is still rendered");
        assert.equal(chrome.statusbar, false, "Terminal chrome: .tv-statusbar is still rendered");
        assert(chrome.probeSurvived,
          "Terminal chrome: the tab was rebuilt when the session connected (the tooltip would go stale)");
        assert.equal(chrome.liveRole, "status",
          "Terminal chrome: the connection live region must keep role=\"status\"");
        assert(chrome.liveText.includes("Connected") && chrome.liveText.includes("127.0.0.1"),
          `Terminal chrome: the live region did not announce the connection, saw ${JSON.stringify(chrome.liveText)}`);

        // 2. The tab's tooltip and accessible description carry host,
        //    platform + version, mode and connection state.
        const facts = await browser.execute(() => {
          const tab = document.querySelector(".session-tab.active");
          const id = tab?.getAttribute("aria-describedby") ?? "";
          const desc = id ? document.getElementById(id) : null;
          const style = desc ? getComputedStyle(desc) : null;
          return {
            status: tab?.getAttribute("data-status") ?? null,
            title: tab?.title ?? "",
            describedby: id,
            description: desc?.textContent ?? "",
            describedHidden: !!desc && style?.display !== "none" && style?.visibility !== "hidden",
          };
        });
        assert.equal(facts.status, "connected",
          `Terminal chrome: the tab data-status did not follow the connection (got ${JSON.stringify(facts.status)})`);
        assert(facts.title.includes(host.display_name),
          `Terminal chrome: the tab tooltip is missing the display name (${JSON.stringify(facts.title)})`);
        for (const expected of ["127.0.0.1", "Linux Bash", "Shell", "Connected"]) {
          assert(facts.title.includes(expected),
            `Terminal chrome: the tab tooltip is missing ${JSON.stringify(expected)} (${JSON.stringify(facts.title)})`);
          assert(facts.description.includes(expected),
            `Terminal chrome: the tab description is missing ${JSON.stringify(expected)} (${JSON.stringify(facts.description)})`);
        }
        assert(facts.describedby.length > 0 && facts.description.length > 0 && facts.describedHidden,
          "Terminal chrome: the tab has no reachable aria-describedby text");

        // 3. The controls menu follows the WAI-ARIA menu-button pattern.
        await browser.execute(() => document.querySelector(".tv-menu-btn")?.focus());
        await browser.keys("\uE007"); // Enter opens the menu and focuses its first item
        await waitForSelector(browser, "#tv-control-menu", "Terminal chrome: Enter did not open the controls menu");
        const opened = await browser.execute(() => ({
          expanded: document.querySelector(".tv-menu-btn")?.getAttribute("aria-expanded"),
          haspopup: document.querySelector(".tv-menu-btn")?.getAttribute("aria-haspopup"),
          role: document.querySelector("#tv-control-menu")?.getAttribute("role"),
          focusedSearch: document.activeElement?.classList.contains("ctx-search") ?? false,
          items: [...document.querySelectorAll("#tv-control-menu .ctx-item")].map((el) => ({
            control: el.dataset.control,
            role: el.getAttribute("role"),
            checked: el.getAttribute("aria-checked"),
            disabled: el.classList.contains("ctx-disabled"),
          })),
        }));
        assert.equal(opened.expanded, "true", "Terminal chrome: the menu button did not report aria-expanded");
        assert.equal(opened.haspopup, "menu", "Terminal chrome: the menu button does not advertise aria-haspopup");
        assert.equal(opened.role, "menu", "Terminal chrome: the popover is not a role=\"menu\"");
        assert(opened.focusedSearch,
          "Terminal chrome: opening the menu did not focus the search field");
        assert.deepEqual(
          opened.items.map((item) => item.control),
          ["theme", "timestamps", "suggestions", "ghost-text", "auto-copy", "highlight"],
          "Terminal chrome: the menu does not host the theme and the five toggles in order",
        );
        assert.deepEqual(
          opened.items.map((item) => item.role),
          ["menuitem", "menuitemcheckbox", "menuitemcheckbox", "menuitemcheckbox",
            "menuitemcheckbox", "menuitemcheckbox"],
          "Terminal chrome: the menu rows do not carry the expected roles",
        );
        // This host has highlight_profile "none": the toggle must be disabled.
        assert.equal(opened.items.find((item) => item.control === "highlight")?.disabled, true,
          "Terminal chrome: output highlighting is not disabled for a host with no highlighter");

        await browser.keys("\uE015"); // ArrowDown
        assert.equal(
          await browser.execute(() => document.activeElement?.dataset?.control ?? null),
          "theme",
          "Terminal chrome: ArrowDown did not move menu focus",
        );

        await browser.keys("\uE00C"); // Escape
        await waitFor(browser, () => !document.querySelector("#tv-control-menu"),
          "Terminal chrome: Escape did not close the menu");
        assert.equal(
          await browser.execute(() => document.querySelector(".tv-menu-btn")?.getAttribute("aria-expanded")),
          "false",
          "Terminal chrome: Escape left aria-expanded true",
        );
        assert(
          await browser.execute(() => document.activeElement?.classList.contains("tv-menu-btn") ?? false),
          "Terminal chrome: Escape did not return focus to the menu button",
        );

        // Tab closes the menu too (focus is on the trigger, so the next Tab
        // continues to the panel button).
        await browser.keys("\uE007"); // reopen
        await waitForSelector(browser, "#tv-control-menu", "Terminal chrome: the menu did not reopen");
        await browser.keys("\uE004"); // Tab
        await waitFor(browser, () => !document.querySelector("#tv-control-menu"),
          "Terminal chrome: Tab did not close the menu");

        // 4. Toggle wiring: each checkbox applies the existing behaviour and
        //    reports its state. A row click leaves the menu open, so the row is
        //    clicked again to flip it back rather than reopening the menu.
        await openControlsMenu(browser, "Terminal chrome: the menu did not open for timestamps");
        await actOn(browser, '#tv-control-menu .ctx-item[data-control="timestamps"]');
        await waitFor(
          browser,
          () => document.querySelector(".tv-terminal")?.classList.contains("timestamps-on")
            ?? false,
          "Terminal chrome: the timestamps toggle did not reach the terminal",
        );
        await waitForSelector(browser, "#tv-control-menu",
          "Terminal chrome: the menu closed after the timestamps click");
        await waitFor(
          browser,
          () => document.querySelector('#tv-control-menu .ctx-item[data-control="timestamps"]')
            ?.getAttribute("aria-checked") === "true",
          "Terminal chrome: the timestamps checkbox did not report checked",
        );
        await waitFor(
          browser,
          () => document.activeElement?.dataset?.control === "timestamps",
          "Terminal chrome: the timestamps row did not take focus",
        );
        await actOn(browser, '#tv-control-menu .ctx-item[data-control="timestamps"]');
        await waitFor(
          browser,
          () => !(document.querySelector(".tv-terminal")?.classList.contains("timestamps-on") ?? true),
          "Terminal chrome: the timestamps toggle did not turn back off",
        );
        await waitFor(
          browser,
          () => document.querySelector('#tv-control-menu .ctx-item[data-control="timestamps"]')
            ?.getAttribute("aria-checked") === "false",
          "Terminal chrome: the timestamps checkbox did not report unchecked after the second click",
        );

        // Auto-copy is the third checkbox; its state is persisted the same way.
        await actOn(browser, '#tv-control-menu .ctx-item[data-control="auto-copy"]');
        await waitForSelector(browser, "#tv-control-menu",
          "Terminal chrome: the menu closed after the auto-copy click");
        await waitFor(
          browser,
          () => document.querySelector('#tv-control-menu .ctx-item[data-control="auto-copy"]')
            ?.getAttribute("aria-checked") === "true",
          "Terminal chrome: the auto-copy checkbox did not report checked",
        );
        await actOn(browser, '#tv-control-menu .ctx-item[data-control="auto-copy"]');
        await waitFor(
          browser,
          () => document.querySelector('#tv-control-menu .ctx-item[data-control="auto-copy"]')
            ?.getAttribute("aria-checked") === "false",
          "Terminal chrome: the auto-copy checkbox did not report unchecked after the second click",
        );

        // The disabled highlighting row still does nothing and still says why.
        const disabledFacts = () => browser.execute(() => {
          const row = document.querySelector('#tv-control-menu .ctx-item[data-control="highlight"]');
          return {
            menu: !!document.querySelector("#tv-control-menu"),
            disabled: row?.classList.contains("ctx-disabled") ?? false,
            checked: row?.getAttribute("aria-checked") ?? "",
            tip: row?.querySelector(".settings-info-tip")?.textContent ?? "",
          };
        });
        const disabledBefore = await disabledFacts();
        assert(disabledBefore.disabled,
          "Terminal chrome: the highlighting row lost its disabled state while the menu stayed open");
        await actOn(browser, '#tv-control-menu .ctx-item[data-control="highlight"]');
        const disabledAfter = await disabledFacts();
        assert(disabledAfter.menu,
          "Terminal chrome: the menu closed after a click on the disabled row");
        assert.equal(disabledAfter.checked, "false",
          "Terminal chrome: the disabled highlighting row changed state");
        assert.match(disabledAfter.tip, /no highlighter profile/,
          "Terminal chrome: the disabled row stopped explaining why it is disabled");

        // Theme cycles; its name and its tip name the current and next state,
        // and the open menu follows without being reopened.
        const themeFacts = () => browser.execute(() => ({
          label: document.querySelector('#tv-control-menu .ctx-item[data-control="theme"] .ctx-label')
            ?.textContent ?? "",
          tip: document.querySelector('#tv-control-menu .ctx-item[data-control="theme"] .settings-info-tip')
            ?.textContent ?? "",
          glyph: document.querySelector('#tv-control-menu .ctx-item[data-control="theme"] .ctx-control')
            ?.innerHTML ?? "",
        }));
        const darkFacts = await themeFacts();
        assert.equal(darkFacts.label, "Terminal theme: Dark",
          "Terminal chrome: the theme item does not name the current theme");
        assert.match(darkFacts.tip, /Next: Warm charcoal\./,
          "Terminal chrome: the theme item does not name the next theme");
        await actOn(browser, '#tv-control-menu .ctx-item[data-control="theme"]');
        await waitForSelector(browser, "#tv-control-menu",
          "Terminal chrome: the menu closed after the theme click");
        await waitFor(
          browser,
          () => document.querySelector('#tv-control-menu .ctx-item[data-control="theme"] .ctx-label')
            ?.textContent === "Terminal theme: Warm charcoal",
          "Terminal chrome: the theme did not cycle",
        );
        const warmFacts = await themeFacts();
        assert.equal(warmFacts.label, "Terminal theme: Warm charcoal",
          "Terminal chrome: the theme did not cycle");
        assert.match(warmFacts.tip, /Next: Cream\./,
          "Terminal chrome: the theme tip did not follow the change");
        assert.notEqual(warmFacts.glyph, darkFacts.glyph,
          "Terminal chrome: the theme glyph did not change with the theme");

        await actOn(browser, '#tv-control-menu .ctx-item[data-control="theme"]');
        await waitFor(
          browser,
          () => document.querySelector('#tv-control-menu .ctx-item[data-control="theme"] .ctx-label')
            ?.textContent === "Terminal theme: Cream",
          "Terminal chrome: the theme did not cycle a second time in the open menu",
        );
        await waitForSelector(browser, "#tv-control-menu",
          "Terminal chrome: the menu closed after the second theme click");
        const creamFacts = await themeFacts();
        assert.equal(creamFacts.label, "Terminal theme: Cream",
          "Terminal chrome: the second theme cycle did not name the new theme");
        assert.match(creamFacts.tip, /Next: Light\./,
          "Terminal chrome: the theme tip did not follow the second cycle");
        assert.notEqual(creamFacts.glyph, warmFacts.glyph,
          "Terminal chrome: the theme glyph did not change on the second cycle");

        // Reopen here so the caret-on-open assertion below still tests opening
        // rather than the focus the row clicks just moved.
        await browser.keys("\uE00C"); // Escape closes the menu
        await waitFor(browser, () => !document.querySelector("#tv-control-menu"),
          "Terminal chrome: Escape did not close the menu after the row clicks");
        await openControlsMenu(browser, "Terminal chrome: the menu did not reopen for the search field");

        // The search field is the menu's first row and typing searches at once.
        const searchOpen = await browser.execute(() => {
          const field = document.querySelector("#tv-control-menu .ctx-search");
          return {
            exists: !!field,
            focused: document.activeElement === field,
            label: field?.getAttribute("aria-label") ?? "",
          };
        });
        assert(searchOpen.exists, "Terminal chrome: the menu has no search field");
        assert.equal(searchOpen.label, "Search terminal",
          "Terminal chrome: the search field has no accessible name");
        assert(searchOpen.focused,
          "Terminal chrome: opening the menu did not put the caret in the search field");

        // A query with no hits reports "0" rather than an empty slot, so
        // "found nothing" is not indistinguishable from "not searched yet".
        await browser.keys("zzzzzz");
        await waitFor(browser, () => {
          const count = document.querySelector("#tv-control-menu .ctx-search-count");
          return count?.textContent === "0";
        }, "Terminal chrome: the menu search field did not report zero matches");
        await setInput(browser, "#tv-control-menu .ctx-search", "");

        await browser.keys("Welcome");
        await waitFor(browser, () => {
          const count = document.querySelector("#tv-control-menu .ctx-search-count");
          return /^\d+$/.test(count?.textContent ?? "") && Number(count?.textContent) > 0;
        }, "Terminal chrome: the menu search field did not report a match count");
        const searchValue = await browser.execute(() =>
          document.querySelector("#tv-control-menu .ctx-search")?.value ?? "");
        assert.equal(searchValue, "Welcome",
          "Terminal chrome: the search field did not keep what was typed");
        await browser.keys("\uE00C"); // Escape closes the menu and drops the marks

        // 5. The panel toggle is icon-only, sits beside the menu button, and
        //    keeps its aria-expanded state.
        const panelButton = await browser.execute(() => {
          const btn = document.querySelector(".tv-panel-btn");
          return {
            text: btn?.textContent?.trim() ?? "",
            label: btn?.getAttribute("aria-label") ?? "",
            controls: btn?.getAttribute("aria-controls") ?? "",
            expanded: btn?.getAttribute("aria-expanded") ?? "",
            inTabBar: !!btn?.closest(".session-tab-bar"),
            besideMenu: !!btn?.previousElementSibling?.classList.contains("tv-menu-btn"),
          };
        });
        assert.equal(panelButton.text, "≡", "Terminal chrome: the panel button still carries text");
        assert.equal(panelButton.label, "Toggle side panel", "Terminal chrome: the panel button lost its accessible name");
        assert.equal(panelButton.controls, "tv-sidebar", "Terminal chrome: the panel button lost aria-controls");
        assert(panelButton.inTabBar && panelButton.besideMenu,
          "Terminal chrome: the panel button is not beside the menu button in the tab bar");
        assert.equal(panelButton.expanded, "false",
          "Terminal chrome: the panel button should start with aria-expanded=\"false\"");

        await actOn(browser, ".tv-panel-btn");
        await waitFor(
          browser,
          () => document.querySelector(".tv-panel-btn")?.getAttribute("aria-expanded") === "true",
          "Terminal chrome: the icon-only panel button did not open the panel",
        );
        await actOn(browser, ".tv-panel-btn");
        await waitFor(
          browser,
          () => document.querySelector(".tv-panel-btn")?.getAttribute("aria-expanded") === "false",
          "Terminal chrome: the icon-only panel button did not close the panel",
        );

        // A menu opened over the terminal must not outlive that view: its items
        // would still act on the hidden terminal. Mod+, switches to Settings,
        // whose global listener runs while the menu owns focus.
        await openControlsMenu(browser, "Terminal chrome: the menu did not open before leaving the terminal");
        await sendKeys(browser, ["\uE009", ",", "\uE000"]);
        await waitFor(
          browser,
          () => !!document.querySelector(".settings-nav-item")
            && !document.querySelector("#tv-control-menu"),
          "Terminal chrome: leaving the terminal view left the controls menu open",
        );
      },
    },
    {
      // Issue #283: turning output highlighting off must undo the forward
      // paint and the retro window alike, without moving the cursor, prompt or
      // scroll position.
      name: "output-highlight-toggle",
      async run(browser, dataDir) {
        await createAndConnect(browser, dataDir, { highlightProfile: "linux-bash" });
        await waitForConnection(browser);

        const highlightRow = '#tv-control-menu .ctx-item[data-control="highlight"]';

        const setHighlight = async (on) => {
          await openControlsMenu(browser, "Output highlight: the controls menu did not open");
          const checked = () => browser.execute(
            (selector) => document.querySelector(selector)?.getAttribute("aria-checked") === "true",
            highlightRow,
          );
          if ((await checked()) !== on) {
            await actOn(browser, highlightRow);
            await browser.waitUntil(async () => (await checked()) === on, {
              timeout: WAIT_MS,
              interval: 100,
              timeoutMsg: `Output highlight: the row did not report ${on}`,
            });
          }
          if (await browser.execute(() => !!document.querySelector("#tv-control-menu"))) {
            await browser.keys("\uE00C");
            await waitFor(browser, () => !document.querySelector("#tv-control-menu"),
              "Output highlight: Escape did not close the controls menu");
          }
        };

        const ipCount = () => browser.execute(() => {
          const buffer = window.__comndTerminal.buffer.active;
          let count = 0;
          for (let y = 0; y < buffer.length; y++) {
            count += (buffer.getLine(y)?.translateToString(true) ?? "")
              .match(/10\.0\.0\.1/g)?.length ?? 0;
          }
          return count;
        });

        const runCommand = async (command) => {
          const before = await ipCount();
          await sendKeys(browser, command);
          await sendKeys(browser, "\uE007");
          await browser.waitUntil(async () => (await ipCount()) > before, {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: `Output highlight: ${JSON.stringify(command)} produced no output`,
          });
        };

        // Decorations are DOM overlays; the yellow cell colour is the renderer's
        // foregroundColor override (DECORATION_COLORS.yellow).
        const paintState = () => browser.execute(() => {
          const buffer = window.__comndTerminal.buffer.active;
          const yellow = "rgb(255, 215, 0)";
          return {
            decorations: document.querySelectorAll(".xterm-decoration.output-highlight").length,
            cells: [...document.querySelectorAll(".xterm-rows span")]
              .filter((element) => element.style.color === yellow).length,
            viewportY: buffer.viewportY,
            baseY: buffer.baseY,
            cursorX: buffer.cursorX,
            cursorY: buffer.cursorY,
            prompt: buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) ?? "",
          };
        });

        // Off (default): new output is plain.
        await runCommand("plain");
        let state = await paintState();
        assert.equal(state.decorations, 0,
          "Output highlight: output was decorated while the feature was off");
        assert.equal(state.cells, 0,
          "Output highlight: off output rendered with the highlight colour");

        // On: the retro pass repaints output already on screen.
        await setHighlight(true);
        await waitFor(browser, () =>
          document.querySelectorAll(".xterm-decoration.output-highlight").length > 0,
        "Output highlight: enabling did not repaint the recent window");
        await waitFor(browser, () =>
          [...document.querySelectorAll(".xterm-rows span")]
            .some((element) => element.style.color === "rgb(255, 215, 0)"),
        "Output highlight: the retro pass did not colour a visible cell");
        state = await paintState();

        // On: the forward pass paints new output.
        const beforeForward = state.decorations;
        await runCommand("forward");
        await browser.waitUntil(async () => (await paintState()).decorations > beforeForward, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Output highlight: the forward path did not decorate new output",
        });

        // Two commands issued back to back: the second write can queue behind
        // the first, so a start row taken from an enqueue-time position would
        // rescan rows the first chunk wrote. Both commands carry a token the
        // rules match (`localhost`), so a wrongly included echo row would be
        // painted yellow and the assertion below would fail.
        const queuedBefore = await ipCount();
        await sendKeys(browser, "x localhost-a");
        await sendKeys(browser, "\uE007");
        await sendKeys(browser, "x localhost-b");
        await sendKeys(browser, "\uE007");
        await browser.waitUntil(async () => (await ipCount()) >= queuedBefore + 2, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Output highlight: the queued commands produced no output",
        });
        const echoRows = await browser.execute(() => {
          const yellow = "rgb(255, 215, 0)";
          const rows = [...document.querySelectorAll(".xterm-rows > div")]
            .filter((row) => /localhost-[ab]/.test(row.textContent ?? ""));
          return {
            rows: rows.length,
            plain: rows.every((row) => [...row.querySelectorAll("span")]
              .every((span) => span.style.color !== yellow)),
            text: rows.map((row) => (row.textContent ?? "").slice(0, 40)),
          };
        });
        assert(echoRows.rows >= 2,
          `Output highlight: expected both echoed commands on screen, saw ${echoRows.rows} row(s)`);
        assert(echoRows.plain,
          `Output highlight: an echoed command row was painted ${JSON.stringify(echoRows.text)}`);

        // Fill the viewport so the scroll-position check is meaningful.
        for (let index = 0; index < 24; index++) await runCommand("fill");
        await browser.waitUntil(async () => (await paintState()).baseY > 0, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Output highlight: output did not fill the viewport",
        });
        await browser.execute(() => window.__comndTerminal.scrollToLine(0));
        const scrolled = await paintState();
        assert(scrolled.viewportY < scrolled.baseY,
          `Output highlight: the buffer did not scroll up `
            + `(viewportY ${scrolled.viewportY}, baseY ${scrolled.baseY})`);

        // Off: every decoration disappears and nothing in the buffer moves.
        await setHighlight(false);
        await waitFor(browser, () =>
          document.querySelectorAll(".xterm-decoration.output-highlight").length === 0,
        "Output highlight: turning off left decorations painted");
        const afterOff = await paintState();
        assert.equal(afterOff.decorations, 0, "Output highlight: no decoration may survive off");
        assert.equal(afterOff.viewportY, scrolled.viewportY,
          "Output highlight: turning off moved the scroll position");
        assert.equal(afterOff.baseY, scrolled.baseY,
          "Output highlight: turning off changed the buffer height");
        assert.equal(afterOff.cursorX, scrolled.cursorX,
          "Output highlight: turning off moved the cursor column");
        assert.equal(afterOff.cursorY, scrolled.cursorY,
          "Output highlight: turning off moved the cursor row");
        assert.equal(afterOff.prompt, scrolled.prompt,
          "Output highlight: turning off changed the prompt line");

        // The viewport now holds output rows; none may still be coloured.
        await browser.execute(() => window.__comndTerminal.scrollToBottom());
        await waitFor(browser, () =>
          [...document.querySelectorAll(".xterm-rows span")]
            .every((element) => element.style.color !== "rgb(255, 215, 0)"),
        "Output highlight: a cell kept the highlight colour after off");

        // Off + a column change: still nothing to repaint.
        const dims = await browser.execute(() => ({
          cols: window.__comndTerminal.cols,
          rows: window.__comndTerminal.rows,
        }));
        await browser.execute(({ cols, rows }) =>
          window.__comndTerminal.resize(Math.max(20, cols - 10), rows), dims);
        await pause(400);
        assert.equal((await paintState()).decorations, 0,
          "Output highlight: a column resize repainted while off");

        // On: the retro window repaints with one decoration per span, not a
        // duplicate layer over an earlier pass.
        await setHighlight(true);
        await waitFor(browser, () =>
          document.querySelectorAll(".xterm-decoration.output-highlight").length > 0,
        "Output highlight: re-enabling did not repaint");
        await browser.execute(() => window.__comndTerminal.scrollToBottom());
        await waitFor(browser, () =>
          [...document.querySelectorAll(".xterm-rows span")]
            .some((element) => element.style.color === "rgb(255, 215, 0)"),
        "Output highlight: re-enabling did not colour a visible cell");
        const positions = await browser.execute(() => {
          const marks = [...document.querySelectorAll(".xterm-decoration.output-highlight")]
            .map((element) => `${element.style.top}|${element.style.left}|${element.style.width}`);
          return { total: marks.length, unique: new Set(marks).size };
        });
        assert(positions.total > 0, "Output highlight: no decorations were registered");
        assert.equal(positions.unique, positions.total,
          "Output highlight: duplicate decorations stacked on the same cells");

        // A resize while on resets and repaints the window. Tag the decorations
        // already on screen, then wait for them to be dropped: waiting for
        // "some decoration exists" would pass on the ones the debounced reset
        // has not removed yet.
        await browser.execute(() => {
          for (const element of document.querySelectorAll(".xterm-decoration.output-highlight")) {
            element.dataset.preResize = "1";
          }
        });
        const resizeDims = await browser.execute(() => ({
          cols: window.__comndTerminal.cols,
          rows: window.__comndTerminal.rows,
        }));
        await browser.execute(({ cols, rows }) =>
          window.__comndTerminal.resize(Math.max(20, cols - 5), rows), resizeDims);
        await browser.waitUntil(async () => browser.execute(() =>
          document.querySelectorAll(".xterm-decoration.output-highlight[data-pre-resize]").length === 0), {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Output highlight: a resize while on did not drop the old decorations",
        }).catch(async (error) => {
          const state = await browser.execute(() => ({
            live: document.querySelectorAll(".xterm-decoration.output-highlight").length,
            stale: document.querySelectorAll(".xterm-decoration.output-highlight[data-pre-resize]").length,
            cols: window.__comndTerminal?.cols,
            bufferType: window.__comndTerminal?.buffer.active.type,
            enabled: localStorage.getItem("comnd-output-highlight"),
          }));
          throw new Error(`${error.message}; state ${JSON.stringify(state)}`);
        });

        // The replacement must paint the matched text: a repaint over the wrong
        // columns, or no repaint at all, leaves nothing yellow here. The
        // viewport is driven to the bottom first so the rows are rendered.
        await browser.execute(() => window.__comndTerminal.scrollToBottom());
        const paintedText = await browser.execute(() => {
          const yellow = "rgb(255, 215, 0)";
          return [...document.querySelectorAll(".xterm-rows > div")]
            .flatMap((row) => {
              const text = [...row.querySelectorAll("span")]
                .filter((span) => span.style.color === yellow)
                .map((span) => span.textContent ?? "")
                .join("");
              return text ? [text] : [];
            });
        });
        assert(
          paintedText.length > 0 && paintedText.every((text) => text === "10.0.0.1"),
          `Output highlight: the repaint after a resize coloured ${JSON.stringify(paintedText)}, not the matched address`,
        );

        await setHighlight(false);
        await waitFor(browser, () =>
          document.querySelectorAll(".xterm-decoration.output-highlight").length === 0,
        "Output highlight: the second off left decorations painted");
      },
    },
    {
      name: "sidebar-pty-resize",
      async run(browser, dataDir) {
        await installSmokeHelpers(browser);
        await launchAndConnect(browser, dataDir);

        const geometry = () => browser.execute(() => {
          const box = (selector) => {
            const element = document.querySelector(selector);
            if (!element) return null;
            const rect = element.getBoundingClientRect();
            return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width };
          };
          // The panel stays in the DOM when closed (`.hidden` = display:none),
          // so visibility is a class/box question, not an existence question.
          const panel = document.querySelector("#tv-sidebar");
          const toggle = document.querySelector(".tv-panel-btn");
          return {
            terminal: box(".tv-terminal"),
            sidebar: box("#tv-sidebar"),
            main: box(".tv-main"),
            sidebarVisible: !!panel
              && panel.getClientRects().length > 0
              && !panel.classList.contains("hidden"),
            expanded: toggle?.getAttribute("aria-expanded") ?? null,
          };
        });

        const closedGeometry = await geometry();
        assert.equal(closedGeometry.sidebarVisible, false,
          "Sidebar resize: the sidebar should start closed");
        assert.equal(closedGeometry.expanded, "false",
          `Sidebar resize: the toggle should report aria-expanded="false", it reports `
          + `${JSON.stringify(closedGeometry.expanded)}`);
        assert(closedGeometry.terminal && closedGeometry.terminal.width > 0,
          "Sidebar resize: the terminal has no measurable width");
        const closedSizes = await lastPtySizes(browser);
        assert(
          closedSizes.length > 0,
          "Sidebar resize: the mock host recorded no PTY size for the initial session",
        );

        await actOn(browser, ".tv-panel-btn");
        await browser.waitUntil(async () => {
          const state = await geometry();
          return state.sidebarVisible && state.expanded === "true";
        }, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Sidebar resize: the sidebar never became visible",
        });
        // The view refits when the container's new width is observed; give the
        // PTY round-trip time to land.
        await pause(800);

        const openGeometry = await geometry();
        assert(
          openGeometry.terminal.width < closedGeometry.terminal.width - 100,
          `Sidebar resize: opening the sidebar did not shrink the terminal `
          + `(${closedGeometry.terminal.width}px -> ${openGeometry.terminal.width}px)`,
        );
        assert(
          openGeometry.sidebar.left >= openGeometry.terminal.right - 1,
          `Sidebar resize: the sidebar overlays the terminal instead of pushing it `
          + `(sidebar left ${openGeometry.sidebar.left}, terminal right ${openGeometry.terminal.right})`,
        );
        assert(
          openGeometry.sidebar.width > 0 && openGeometry.sidebar.width < openGeometry.main.width,
          `Sidebar resize: the sidebar is not laid out inside the terminal row `
          + `(${openGeometry.sidebar.width}px of ${openGeometry.main.width}px)`,
        );

        await browser.waitUntil(async () => (await lastPtySizes(browser)).length > closedSizes.length, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Sidebar resize: opening the sidebar never resized the remote PTY",
        });
        const openSizes = await lastPtySizes(browser);
        const before = closedSizes[closedSizes.length - 1];
        const after = openSizes[openSizes.length - 1];
        assert(
          after[0] < before[0],
          `Sidebar resize: the PTY width did not follow the terminal (${before[0]} cols -> ${after[0]} cols)`,
        );

        // Closing the sidebar must restore the terminal and the PTY width.
        await actOn(browser, ".tv-panel-btn");
        await browser.waitUntil(async () => {
          const state = await geometry();
          return !state.sidebarVisible && state.expanded === "false";
        }, {
          timeout: WAIT_MS,
          interval: 100,
          timeoutMsg: "Sidebar resize: the sidebar did not close",
        });
        await pause(800);
        const restored = await geometry();
        assert(
          Math.abs(restored.terminal.width - closedGeometry.terminal.width) < 2,
          `Sidebar resize: closing the sidebar did not restore the terminal width `
          + `(${closedGeometry.terminal.width}px -> ${restored.terminal.width}px)`,
        );
        const finalSizes = await lastPtySizes(browser);
        assert(
          finalSizes.length > openSizes.length && finalSizes[finalSizes.length - 1][0] >= before[0],
          `Sidebar resize: closing the sidebar did not restore the PTY width `
          + `(sizes ${JSON.stringify(finalSizes)})`,
        );
      },
    },
    {
      // Issue #133: the KB browse detail actions and the command count must stay
      // on screen at the window the app opens with (1200x800 per
      // src-tauri/tauri.conf.json), so this scenario never resizes the window.
      name: "kb-layout",
      async run(browser) {
        await openNavSection(browser, "kb");
        await actOn(browser, '.nav-item[data-section="kb"][data-sub-id="browse"]');
        await waitFor(
          browser,
          () => !!document.querySelector(".kb-command-item"),
          "KB layout: the browse list never rendered a command",
        );
        // Any command works for the detail pane, so take the first one rather
        // than depending on one platform's ordering.
        await actOn(browser, ".kb-command-item");
        await waitFor(
          browser,
          () => !!document.querySelector("#kb-cmd-edit-btn"),
          "KB layout: selecting a command did not render the detail actions",
        );

        for (const id of ["#kb-cmd-edit-btn", "#kb-cmd-ignore-btn", "#kb-cmd-delete-btn"]) {
          await assertControlInWindow(browser, id, 0, "KB layout");
        }

        // "Fully inside the viewport" is both axes: a count pushed below the
        // window would leave its horizontal position alone, so checking only
        // left/right would still pass.
        const count = await browser.execute(() => {
          const el = document.querySelector(".kb-count");
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return {
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
            width: window.innerWidth,
            height: window.innerHeight,
          };
        });
        assert(count, "KB layout: .kb-count was never rendered");
        assert(
          count.left >= 0 && count.right <= count.width
            && count.top >= 0 && count.bottom <= count.height,
          `KB layout: .kb-count is outside the window `
            + `(left ${Math.round(count.left)}, top ${Math.round(count.top)}, `
            + `right ${Math.round(count.right)}, bottom ${Math.round(count.bottom)}, `
            + `window ${count.width}x${count.height})`,
        );

        const detail = await browser.execute(() => {
          const el = document.querySelector(".kb-command-detail");
          if (!el) return null;
          return { clientWidth: el.clientWidth, scrollWidth: el.scrollWidth };
        });
        assert(detail, "KB layout: .kb-command-detail was never rendered");
        assert.equal(
          detail.clientWidth,
          detail.scrollWidth,
          `KB layout: .kb-command-detail scrolls horizontally `
            + `(clientWidth ${detail.clientWidth}, scrollWidth ${detail.scrollWidth})`,
        );
      },
    },
    {
      // Issue #133: the same geometry rules for the terminal's side panel, which
      // renders the same SidebarContent markup in a 320px column.
      name: "terminal-sidebar-layout",
      async run(browser, dataDir) {
        await installSmokeHelpers(browser);
        await launchAndConnect(browser, dataDir);
        await enableSuggestions(browser);
        await actOn(browser, ".tv-panel-btn");
        await waitFor(
          browser,
          () => document.querySelector(".tv-panel-btn")?.getAttribute("aria-expanded") === "true",
          "Terminal sidebar layout: the side panel did not open",
        );
        await sendKeys(browser, "ip r");
        await waitFor(
          browser,
          () => !!document.querySelector(".sb-content .cmd-name"),
          "Terminal sidebar layout: typing a command did not fill the side panel",
        );

        // One copy button per example, so index through however many the
        // command renders rather than assuming a fixed count.
        const copies = await browser.execute(
          () => document.querySelectorAll(".sb-content .example-copy").length,
        );
        assert(
          copies > 0,
          "Terminal sidebar layout: the side panel rendered no example copy button",
        );
        for (let i = 0; i < copies; i += 1) {
          await assertControlInWindow(browser, ".sb-content .example-copy", i, "Terminal sidebar layout",
            { scroll: true });
        }
        await assertControlInWindow(browser, ".sb-content .cmd-ref-link", 0, "Terminal sidebar layout",
          { scroll: true });
        // The resizer is unhidden by toggleSidebar, so it must be on screen
        // whenever the panel is open.
        await assertControlInWindow(browser, "#tv-sidebar-resizer", 0, "Terminal sidebar layout",
          { scroll: true });

        const content = await browser.execute(() => {
          const el = document.querySelector(".sb-content");
          if (!el) return null;
          return { clientWidth: el.clientWidth, scrollWidth: el.scrollWidth };
        });
        assert(content, "Terminal sidebar layout: .sb-content was never rendered");
        assert.equal(
          content.clientWidth,
          content.scrollWidth,
          `Terminal sidebar layout: .sb-content scrolls horizontally `
            + `(clientWidth ${content.clientWidth}, scrollWidth ${content.scrollWidth})`,
        );

        // The grid must fit inside the pane's inset. FitAddon proposes rows and
        // cols from parseInt(getComputedStyle(.tv-terminal).width), and Chrome
        // reports the *border* box there for a border-box element, so an inset
        // that the fit cannot see leaves the grid hanging past it into
        // overflow:hidden — the last row and column are silently clipped.
        // Rect-based, so it measures the outcome rather than restating the CSS.
        const grid = await browser.execute(() => {
          const term = document.querySelector(".tv-terminal");
          const screen = term?.querySelector(".xterm-screen");
          if (!term || !screen) return null;
          const cs = getComputedStyle(term);
          const r = term.getBoundingClientRect();
          const s = screen.getBoundingClientRect();
          return {
            padLeft: parseFloat(cs.paddingLeft),
            padRight: parseFloat(cs.paddingRight),
            padTop: parseFloat(cs.paddingTop),
            padBottom: parseFloat(cs.paddingBottom),
            left: s.left - r.left,
            top: s.top - r.top,
            right: r.right - s.right,
            bottom: r.bottom - s.bottom,
          };
        });
        assert(grid, "Terminal sidebar layout: the terminal grid was never rendered");
        assert(
          grid.padLeft > 0 && grid.padTop > 0 && grid.padRight > 0 && grid.padBottom > 0,
          `Terminal sidebar layout: the terminal screen has no inset from the pane frame `
            + `(padding ${grid.padTop}px ${grid.padRight}px ${grid.padBottom}px ${grid.padLeft}px)`,
        );
        // 1px tolerance for subpixel rounding of fractional cell widths.
        assert(
          grid.left >= grid.padLeft - 1
            && grid.top >= grid.padTop - 1
            && grid.right >= grid.padRight - 1
            && grid.bottom >= grid.padBottom - 1,
          `Terminal sidebar layout: the terminal grid overflows its inset `
            + `(left ${grid.left} for ${grid.padLeft}px padding, top ${grid.top} for `
            + `${grid.padTop}px, right ${grid.right} for ${grid.padRight}px, bottom `
            + `${grid.bottom} for ${grid.padBottom}px)`,
        );

        // Everything from the tab bar down lives inside `.app-content`, whose
        // `overflow: hidden` is the real clip edge. The tab host is a column
        // flex container so the bar's height comes off the session wrapper; if
        // the wrapper goes back to filling the host's whole height from below
        // the bar, the bottom of the terminal view hangs past that edge and the
        // pane frame's bottom border is clipped away. This also proves the
        // toolbar and device status bar are gone: only the tab bar and the
        // terminal remain.
        const clip = await browser.execute(() => {
          const content = document.querySelector(".app-content");
          const wrap = document.querySelector(".tv-terminal-wrap");
          if (!content || !wrap) return null;
          const bottom = content.getBoundingClientRect().bottom
            - parseFloat(getComputedStyle(content).borderBottomWidth);
          return {
            wrap: wrap.getBoundingClientRect().bottom - bottom,
            permanentChrome: document.querySelectorAll(".tv-topbar, .tv-statusbar").length,
            tabBar: !!document.querySelector(".session-tab-bar"),
          };
        });
        assert(clip, "Terminal sidebar layout: the terminal pane was never rendered");
        assert(
          clip.tabBar && clip.permanentChrome === 0,
          `Terminal sidebar layout: expected only the session tab bar as permanent chrome, `
            + `saw ${clip.permanentChrome} leftover band(s)`,
        );
        // 1px tolerance for subpixel rounding at fractional display scale.
        assert(
          clip.wrap <= 1,
          `Terminal sidebar layout: the bottom of the terminal view is clipped `
            + `(frame ${clip.wrap}px past the bottom of .app-content)`,
        );

        // Issues #176/#177: the three tab buttons are icon-only, while the
        // Undock control keeps its word. At the 240px minimum width and the
        // largest UI text scale the strip must wrap rather than let a control
        // paint over its neighbour, and nothing may be clipped. Measured from
        // rendered rectangles, so it proves the outcome rather than restating
        // the CSS.
        await browser.execute(() => {
          document.documentElement.style.setProperty("--text-scale", "1.5");
          document.querySelector("#tv-sidebar-resizer")?.focus();
        });
        assert.equal(
          await browser.execute(() => document.activeElement?.id ?? ""),
          "tv-sidebar-resizer",
          "Terminal sidebar layout: the resizer did not take keyboard focus",
        );
        await browser.keys(["\uE011"]); // Home: the resizer's own 240px stop
        await pause(300);
        const strip = await browser.execute(() => {
          const sidebar = document.querySelector("#tv-sidebar");
          if (!sidebar) return null;
          const frame = sidebar.getBoundingClientRect();
          // A hidden NetBox tab (user host) has no layout, so it is not a box
          // the strip has to keep inside the panel.
          const boxes = [...sidebar.querySelectorAll(".sb-toggle > *")]
            .filter((element) => element.getClientRects().length > 0)
            .map((element) => {
              const rect = element.getBoundingClientRect();
              return {
                name: element.id || element.textContent?.trim() || "?",
                left: rect.left,
                right: rect.right,
                top: rect.top,
                bottom: rect.bottom,
                clipped: element.scrollWidth > element.clientWidth + 1,
              };
            });
          return { frame: { left: frame.left, right: frame.right, width: frame.width }, boxes };
        });
        assert(strip, "Terminal sidebar layout: the tab strip was never rendered");
        assert(
          Math.abs(strip.frame.width - 240) <= 2,
          `Terminal sidebar layout: Home did not take the panel to 240px `
            + `(it is ${strip.frame.width}px)`,
        );
        assert(
          strip.boxes.length >= 3,
          `Terminal sidebar layout: expected the icon tabs and Undock, found ${strip.boxes.length} item(s)`,
        );
        for (const box of strip.boxes) {
          assert(
            !box.clipped,
            `Terminal sidebar layout: "${box.name}" is clipped at 240px with `
              + `the largest text scale`,
          );
          assert(
            box.left >= strip.frame.left - 1 && box.right <= strip.frame.right + 1,
            `Terminal sidebar layout: "${box.name}" escapes the panel at 240px `
              + `(${box.left}-${box.right} against ${strip.frame.left}-${strip.frame.right})`,
          );
        }
        for (let i = 0; i < strip.boxes.length; i += 1) {
          for (let j = i + 1; j < strip.boxes.length; j += 1) {
            const a = strip.boxes[i];
            const b = strip.boxes[j];
            const sharesRow = a.top < b.bottom - 1 && b.top < a.bottom - 1;
            assert(
              !sharesRow || a.right <= b.left + 1 || b.right <= a.left + 1,
              `Terminal sidebar layout: "${a.name}" overlaps "${b.name}" at 240px `
                + `with the largest text scale`,
            );
          }
        }
        await browser.execute(() => {
          document.documentElement.style.removeProperty("--text-scale");
        });
      },
    },
    {
      // Issue #176, ADR-003: the panel can undock into its own OS window, and
      // undocking is what gives the terminal the full width back. Driven only by
      // Ctrl+Shift+B, so the keyboard path is the one proved here.
      name: "panel-undock-dock",
      async run(browser, dataDir) {
        await installSmokeHelpers(browser);
        await launchAndConnect(browser, dataDir);

        const layout = () => browser.execute(() => {
          const box = (selector) => {
            const element = document.querySelector(selector);
            if (!element) return null;
            const rect = element.getBoundingClientRect();
            return { left: rect.left, right: rect.right, width: rect.width };
          };
          const panel = document.querySelector("#tv-sidebar");
          return {
            terminal: box(".tv-terminal"),
            sidebar: box("#tv-sidebar"),
            main: box(".tv-main"),
            // The panel stays in the DOM when it is not docked, so visibility is
            // a class/box question, not an existence question.
            sidebarVisible: !!panel
              && panel.getClientRects().length > 0
              && !panel.classList.contains("hidden"),
          };
        });

        const closed = await layout();
        assert(closed.terminal && closed.terminal.width > 0,
          "Panel undock: the terminal has no measurable width");
        assert.equal(closed.sidebarVisible, false, "Panel undock: the panel should start closed");
        const closedSizes = await lastPtySizes(browser);
        assert(closedSizes.length > 0, "Panel undock: the mock host recorded no PTY size");
        const closedCols = closedSizes[closedSizes.length - 1][0];

        // 1. Closed → open, docked: still one window, and the terminal narrows.
        await panelShortcut(browser);
        await waitFor(browser, () => {
          const panel = document.querySelector("#tv-sidebar");
          return !!panel && panel.getClientRects().length > 0
            && !panel.classList.contains("hidden");
        }, "Panel undock: the shortcut did not open the panel");
        assert.equal((await windowHandles(browser)).length, 1,
          "Panel undock: opening the panel docked must not create a window");
        // The view refits 250 ms after the layout change and resizes the PTY then.
        await pause(800);
        const docked = await layout();
        assert(docked.sidebar && docked.sidebar.width > 0,
          "Panel undock: the docked panel has no width");
        assert(
          docked.terminal.width < closed.terminal.width - 100,
          `Panel undock: opening the docked panel did not narrow the terminal `
            + `(${closed.terminal.width}px -> ${docked.terminal.width}px)`,
        );
        await browser.waitUntil(
          async () => (await lastPtySizes(browser)).length > closedSizes.length,
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "Panel undock: opening the docked panel never resized the remote PTY",
          },
        );
        const dockedSizes = await lastPtySizes(browser);
        const dockedCols = dockedSizes[dockedSizes.length - 1][0];
        assert(
          dockedCols < closedCols,
          `Panel undock: the PTY width did not follow the docked panel `
            + `(${closedCols} cols -> ${dockedCols} cols)`,
        );

        // Widen the docked panel through the resizer's own keyboard path, so the
        // redock assertion cannot pass by falling back to the 320px default. The
        // write is debounced, so wait for the config to catch up: the saved value
        // is what docking must restore.
        await browser.execute(() => document.querySelector("#tv-sidebar-resizer")?.focus());
        assert.equal(
          await browser.execute(() => document.activeElement?.id ?? ""),
          "tv-sidebar-resizer",
          "Panel undock: the resizer did not take keyboard focus",
        );
        for (let i = 0; i < 3; i += 1) await browser.keys(["\uE008", "\uE012"]);
        await pause(900);
        const widened = (await layout()).sidebar.width;
        assert(
          widened > docked.sidebar.width + 20,
          `Panel undock: the resizer did not widen the docked panel `
            + `(${docked.sidebar.width}px -> ${widened}px)`,
        );
        const savedWidth = (await invoke(browser, "panel_get_state")).docked_width;
        assert(
          Math.abs(savedWidth - Math.round(widened)) <= 2,
          `Panel undock: the widened width was not saved `
            + `(config ${savedWidth}px, live ${widened}px)`,
        );

        // 2. Open → undocked: the panel leaves the row and the terminal takes
        //    the full width back, through the same fit() → ssh_resize path.
        await panelShortcut(browser);
        await waitForWindowCount(browser, 2,
          "Panel undock: undocking did not put the panel in its own window");
        const panelInfo = await singlePanelWindow(browser, "Panel undock");
        assert(panelInfo.width > 0 && panelInfo.height > 0,
          `Panel undock: the panel window has no size `
            + `(${panelInfo.width}x${panelInfo.height})`);
        await waitFor(browser, () => {
          const panel = document.querySelector("#tv-sidebar");
          return !panel || panel.getClientRects().length === 0
            || panel.classList.contains("hidden");
        }, "Panel undock: the docked panel did not leave the terminal row");
        await pause(800);
        const undocked = await layout();
        assert(
          Math.abs(undocked.terminal.width - closed.terminal.width) <= 1,
          `Panel undock: undocking did not give the terminal the full width `
            + `(${undocked.terminal.width}px, closed was ${closed.terminal.width}px)`,
        );
        await browser.waitUntil(
          async () => (await lastPtySizes(browser)).length > dockedSizes.length,
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "Panel undock: undocking never resized the remote PTY",
          },
        );
        const undockedSizes = await lastPtySizes(browser);
        const undockedCols = undockedSizes[undockedSizes.length - 1][0];
        assert(
          Math.abs(undockedCols - closedCols) <= 1,
          `Panel undock: the PTY width did not widen back on undock `
            + `(${dockedCols} cols docked, ${undockedCols} cols undocked, `
            + `${closedCols} cols closed)`,
        );

        // 3. The panel's own window offers Dock and not Undock.
        const panelTarget = await switchToWindow(browser, "panel",
          "Panel undock: the undocked panel window never became scriptable");
        await waitFor(browser, () => !!document.querySelector(".pw-title"),
          "Panel undock: the panel window did not render its header");
        assert.equal(
          await browser.execute(() => document.querySelectorAll("#panel-dock").length),
          1,
          "Panel undock: the undocked panel window has no Dock control",
        );
        assert.equal(
          await browser.execute(() => document.querySelectorAll("#panel-undock").length),
          0,
          "Panel undock: the undocked panel window offers Undock; dock is the only way back",
        );

        // 4. Dock by key from the panel window: one window again, the panel back
        //    at the width it was docked at. Docking destroys the window the key
        //    went to, so re-target the main handle before polling — a command
        //    sent to a window that closed mid-command fails instead of returning.
        await panelShortcut(browser).catch((caught) => {
          if (!/no such window/i.test(String(caught?.message ?? caught))) throw caught;
        });
        await browser.switchToWindow(panelTarget.previous);
        await waitForNoWindow(browser, "panel",
          "Panel undock: docking from the panel window did not close it");
        await waitForWindowCount(browser, 1,
          "Panel undock: docking left an extra window behind");
        await browser.switchToWindow(panelTarget.previous);
        await waitFor(browser, () => {
          const panel = document.querySelector("#tv-sidebar");
          return !!panel && panel.getClientRects().length > 0
            && !panel.classList.contains("hidden");
        }, "Panel undock: docking did not bring the panel back into the terminal row");
        await pause(800);
        const redocked = await layout();
        assert(
          Math.abs(redocked.sidebar.width - savedWidth) <= 1,
          `Panel undock: docking did not restore the saved width `
            + `(${savedWidth}px saved, ${redocked.sidebar.width}px after redocking)`,
        );
        assert(
          redocked.sidebar.left >= redocked.terminal.right - 1,
          `Panel undock: the docked panel overlays the terminal instead of pushing it `
            + `(sidebar left ${redocked.sidebar.left}, terminal right ${redocked.terminal.right})`,
        );
        assert(
          redocked.terminal.width < undocked.terminal.width - 100,
          `Panel undock: docking did not narrow the terminal again `
            + `(${undocked.terminal.width}px -> ${redocked.terminal.width}px)`,
        );
        await browser.waitUntil(
          async () => (await lastPtySizes(browser)).length > undockedSizes.length,
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "Panel undock: docking never resized the remote PTY back",
          },
        );
        const redockedCols = (await lastPtySizes(browser)).slice(-1)[0][0];
        assert(
          redockedCols < undockedCols,
          `Panel undock: the PTY width did not follow the docked panel again `
            + `(${undockedCols} cols -> ${redockedCols} cols)`,
        );

        // 5. Undock again and ask for the window a second time: the same single
        //    window comes back, never a copy. The WebDriver handle proves reuse —
        //    destroying and rebuilding the window at the same width would satisfy
        //    the count and the width on its own.
        await panelShortcut(browser);
        await waitForWindowCount(browser, 2,
          "Panel undock: undocking a second time did not open exactly one window");
        const firstTarget = await switchToWindow(browser, "panel",
          "Panel undock: the second undock did not open a panel window");
        const first = await singlePanelWindow(browser, "Panel undock (second undock)");
        await browser.switchToWindow(firstTarget.previous);
        await invoke(browser, "panel_open");
        await pause(500);
        await waitForWindowCount(browser, 2,
          "Panel undock: requesting the panel window again created a second copy");
        const second = await singlePanelWindow(browser, "Panel undock (reopened)");
        assert.equal(second.width, first.width,
          `Panel undock: the reused window changed width `
            + `(${first.width}px -> ${second.width}px)`);
        const again = await switchToWindow(browser, "panel",
          "Panel undock: the requested panel window never became scriptable");
        assert.equal(again.handle, firstTarget.handle,
          "Panel undock: the panel window was destroyed and rebuilt instead of reused");
        await browser.switchToWindow(again.previous);

        // 6. Finish docked, so the app is left in its default home for teardown.
        await panelShortcut(browser);
        await waitForNoWindow(browser, "panel",
          "Panel undock: the final dock did not close the panel window");
        await waitForWindowCount(browser, 1,
          "Panel undock: the final dock left an extra window behind");
      },
    },
    panelUndockRelaunchScenario(),
    {
      name: "accessible-names-toasts",
      async run(browser, dataDir) {
        await installSmokeHelpers(browser);
        await createHost(browser, { display_name: "Names host" });
        await browser.refresh();
        await waitForSelector(browser, ".hs-host-list", "Accessible names: the host list did not render");
        await installSmokeHelpers(browser);

        // Controls with no visible label must carry a name.
        assertNamedControls(await browser.execute(() => window.__comndSmoke.unnamed("body")),
          "Accessible names: the connection manager");

        await openSettings(browser);
        for (const item of ["general", "theme", "terminal", "reading-comfort", "netbox"]) {
          await openSettingsItem(browser, item);
          assertNamedControls(await browser.execute(() => window.__comndSmoke.unnamed("body")),
            `Accessible names: the ${item} settings`);
        }

        // An error toast must be announced, not merely drawn: it needs an
        // alert role inside a live region, and its dismiss control a name.
        await configureNetbox(browser);
        await invoke(browser, "test_netbox_set_scenario", { scenario: "server_error" });
        await clearToasts(browser);
        await actOn(browser, "#netbox-sync-btn");
        const toast = await waitForToast(browser, /Sync failed: NetBox server error \(HTTP 500\)/,
          "Accessible names");
        const errorToast = toast.toasts.find((entry) => /Sync failed/.test(entry.message));
        assert(errorToast, "Accessible names: the error toast disappeared before it could be asserted");
        assert.equal(toast.live, "polite",
          `Accessible names: the toast container must be a polite live region, its aria-live is ${JSON.stringify(toast.live)}`);
        assert.equal(errorToast.role, "alert",
          `Accessible names: the error toast must be announced as an alert, its role is ${JSON.stringify(errorToast.role)}`);
        assert.equal(errorToast.insideLiveRegion, true,
          "Accessible names: the error toast is outside any live region");
        assert.equal(errorToast.dismissName, "Dismiss notification",
          `Accessible names: the toast dismiss button is named ${JSON.stringify(errorToast.dismissName)}`);
      },
    },
    {
      name: "themes-and-text-scale",
      async run(browser, dataDir) {
        await installSmokeHelpers(browser);
        // A folder label long enough that the 240px panel cannot hold it at the
        // Reading Comfort maximum: the case issue #100 (finding F-3) reports.
        const folder = await invoke(browser, "save_host_group", {
          id: null,
          name: "Regional core switches",
          parentId: null,
          color: null,
          icon: null,
        });
        await createHost(browser, { display_name: "Theme host" });
        await browser.refresh();
        await waitForSelector(browser, ".hs-host-list", "Theme: the host list did not render");
        await installSmokeHelpers(browser);
        await openSettings(browser);
        await openSettingsItem(browser, "theme");
        await waitForSelector(browser, "#theme-app", "Theme: the theme picker did not render");

        const applyTheme = async (theme) => {
          await setInput(browser, "#theme-app", theme);
          await browser.waitUntil(
            async () => (await browser.execute(() => document.documentElement.dataset.theme)) === theme,
            { timeout: WAIT_MS, interval: 100, timeoutMsg: `Theme: the ${theme} theme was not applied` },
          );
          return browser.execute(() => {
            const root = getComputedStyle(document.documentElement);
            // .app-nav-shell carries the nav chrome background now; the
            // .app-nav scroll box inside it is transparent.
            const shell = document.querySelector(".app-nav-shell");
            const nav = document.querySelector(".app-nav");
            return {
              theme: document.documentElement.dataset.theme,
              bg: root.getPropertyValue("--color-surface-primary").trim(),
              navBackground: shell ? getComputedStyle(shell).backgroundColor : "",
              scrollbarThumb: root.getPropertyValue("--color-scrollbar-thumb").trim(),
              scrollbarColor: nav ? getComputedStyle(nav).scrollbarColor : "",
              // Decided by the engine, not by the values under test.
              supportsScrollbarColor: CSS.supports("scrollbar-color", "auto"),
            };
          });
        };

        const applied = {};
        for (const theme of ["dark", "light", "solarized-light"]) {
          applied[theme] = await applyTheme(theme);
          assert.equal(applied[theme].theme, theme, `Theme: ${theme} did not reach the document`);
          assert(applied[theme].bg.length > 0,
            `Theme: ${theme} defines no --color-surface-primary token`);
          assertNamedControls(await browser.execute(() => window.__comndSmoke.unnamed("body")),
            `Theme: the ${theme} theme`);
          assertNothingClipped(await browser.execute(() => window.__comndSmoke.clipped("body")),
            `Theme: the ${theme} theme clips controls`);
        }
        const backgrounds = new Set(Object.values(applied).map((entry) => entry.bg));
        assert.equal(
          backgrounds.size,
          3,
          `Theme: dark, light and solarized-light must render distinct chrome, saw `
          + `${JSON.stringify([...backgrounds])}`,
        );
        // The token existing is not the same as it reaching the chrome: the
        // nav panel has to repaint for each theme too.
        const navBackgrounds = new Set(Object.values(applied).map((entry) => entry.navBackground));
        assert.equal(
          navBackgrounds.size,
          3,
          `Theme: the nav panel must repaint for each theme, saw `
          + `${JSON.stringify([...navBackgrounds])}`,
        );
        // The nav scrolls on both axes, so its horizontal bar has to be legible
        // against every theme too. The thumb colour is a token, and base.css
        // paints both axes from it.
        const scrollbarThumbs = new Set(Object.values(applied).map((entry) => entry.scrollbarThumb));
        assert.equal(
          scrollbarThumbs.size,
          3,
          `Theme: the scrollbar thumb must be theme-specific, saw `
          + `${JSON.stringify([...scrollbarThumbs])}`,
        );
        // Engines that paint scrollbar-color report the resolved token here;
        // the WebKit-only engines report "auto" and are painted by
        // ::-webkit-scrollbar-thumb instead, which is the same token.
        const themedScrollbars = new Set(Object.values(applied).map((entry) => entry.scrollbarColor));
        if (applied.dark.supportsScrollbarColor) {
          assert.equal(
            themedScrollbars.size,
            3,
            `Theme: the nav scrollbars must repaint for each theme, saw `
            + `${JSON.stringify([...themedScrollbars])}`,
          );
        }
        await applyTheme("dark");

        // Reading Comfort, then enlarged UI text, both measured rather than
        // assumed: the scale token must change and the text must grow.
        await openSettingsItem(browser, "reading-comfort");
        await waitForSelector(browser, "#rc-enabled", "Reading Comfort: the mode switch did not render");
        const measure = () => browser.execute(() => {
          const label = document.querySelector('.settings-nav-item[data-item-id="reading-comfort"]');
          return {
            scale: getComputedStyle(document.documentElement).getPropertyValue("--text-scale").trim(),
            fontSize: label ? parseFloat(getComputedStyle(label).fontSize) : 0,
            readingComfort: document.documentElement.dataset.readingComfort ?? "off",
          };
        });
        const before = await measure();
        await actOn(browser, "#rc-enabled");
        await browser.waitUntil(
          async () => (await measure()).readingComfort === "on",
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "Reading Comfort: the mode never turned on" },
        );
        await waitForSelector(browser, "#rc-ui-scale", "Reading Comfort: the text scale control did not render");
        // Act inside the poll, like actOn: a set dispatched while the pane is
        // being rebuilt can land on a node the render has already replaced, and
        // re-applying a value the app already holds is harmless. The read is
        // what passes, so a slider that does nothing still fails.
        await browser.waitUntil(
          async () => {
            await setInput(browser, "#rc-ui-scale", "1.5");
            return Math.abs(parseFloat((await measure()).scale) - 1.5) < 0.001;
          },
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "Reading Comfort: the UI text scale never reached 1.5x",
          },
        );
        const after = await measure();
        assert(
          after.fontSize > before.fontSize,
          `Enlarged text: the 1.5x UI scale did not grow interface text `
          + `(${before.fontSize}px -> ${after.fontSize}px)`,
        );
        assertNothingClipped(await browser.execute(() => window.__comndSmoke.clipped("body")),
          "Enlarged text: controls are clipped at the 1.5x UI scale");
        assert.deepEqual(await browser.execute(() => window.__comndSmoke.overlaps("body")), [],
          "Enlarged text: controls overlap at the 1.5x UI scale");

        // Issue #100 / F-3: at the maximum scale a folder name must read in
        // full. Rows size to their own text and .app-nav scrolls, so no label
        // is allowed to fall back to its ellipsis.
        const navText = await browser.execute((groupId) => {
          const panel = document.querySelector(".app-nav");
          const labels = [...document.querySelectorAll(".app-nav .nav-item-label")]
            .filter((el) => el.getClientRects().length > 0);
          const group = document.querySelector(`.nav-group-row[data-group-id="${groupId}"] .nav-item-label`);
          const toggle = document.querySelector(".nav-group-row .nav-toggle");
          const toggleBox = toggle?.getBoundingClientRect();
          const panelBox = panel?.getBoundingClientRect();
          return {
            truncated: labels
              .filter((el) => el.scrollWidth > el.clientWidth + 1)
              .map((el) => el.textContent.trim()),
            groupText: group ? group.textContent.trim() : "",
            groupFits: group ? group.scrollWidth <= group.clientWidth + 1 : false,
            overflowX: panel ? getComputedStyle(panel).overflowX : "",
            // Scrolled to the start, which is where the panel opens: the
            // expand/collapse chevron leads the row and must stay on screen.
            chevronVisible: !!toggleBox && !!panelBox
              && toggleBox.width > 4
              && toggleBox.left >= panelBox.left - 1
              && toggleBox.right <= panelBox.right + 1,
          };
        }, folder.id);
        assert.deepEqual(
          navText.truncated,
          [],
          "Enlarged text: nav labels are still truncated at the 1.5x UI scale "
          + `(${JSON.stringify(navText.truncated)})`,
        );
        assert(
          navText.groupText.length >= 12 && navText.groupFits,
          `Enlarged text: the folder label "${navText.groupText}" `
          + `(${navText.groupText.length} characters) does not render in full`,
        );
        assert.equal(
          navText.overflowX,
          "auto",
          `Enlarged text: the nav panel cannot scroll to a wider name `
          + `(overflow-x is ${navText.overflowX})`,
        );
        assert(
          navText.chevronVisible,
          "Enlarged text: the expand/collapse chevron is outside the nav panel",
        );
      },
    },
    {
      name: "small-window-long-names",
      async run(browser, dataDir) {
        await installSmokeHelpers(browser);
        const group = await invoke(browser, "save_host_group", {
          id: null,
          name: "Long name group",
          parentId: null,
          color: null,
          icon: null,
        });
        const nestedGroup = await invoke(browser, "save_host_group", {
          id: null,
          name: "Nested subgroup with a long name",
          parentId: group.id,
          color: null,
          icon: null,
        });
        const longName = "core-sw1.site-very-long-region-name.example.internal";
        const hosts = [];
        for (const name of [longName, "edge-router-2", "fw-cluster-3"]) {
          hosts.push(await createHost(browser, {
            display_name: name,
            hostname: `${name}.example.internal`,
            group_id: group.id,
          }));
        }
        await browser.refresh();
        await waitForSelector(browser, ".nav-panel", "Small window: the nav panel did not render");
        await installSmokeHelpers(browser);

        // The smallest window the app allows: minWidth 800, minHeight 600.
        await resizeWindow(browser, 800, 600);
        const size = await browser.execute(() => ({ width: window.innerWidth, height: window.innerHeight }));
        assert(
          size.width <= 840 && size.height <= 640,
          `Small window: the window did not shrink to 800x600 (it reports ${size.width}x${size.height})`,
        );

        // Expand the folder tree so the long names are actually rendered.
        await expandNavGroup(browser, group.id);
        await waitForSelector(browser, `.nav-host-row[data-host-id="${hosts[0].id}"]`,
          "Small window: the long host row did not become visible", { visible: true });
        await expandNavGroup(browser, nestedGroup.id);
        await waitForSelector(browser, `.nav-group-row[data-group-id="${nestedGroup.id}"]`,
          "Small window: the nested group row did not become visible", { visible: true });
        // Rows a group expand inserts belong to the same roving group: the
        // whole panel stays one Tab stop with the arrows moving inside it.
        await assertRovingGroup(browser, {
          group: ".nav-panel",
          item: ".nav-section-header, .nav-item",
          label: "Expanded folder tree: nav panel",
        });

        assertNothingClipped(await browser.execute(() => window.__comndSmoke.clipped(".nav-panel")),
          "Small window: the nav panel clips a control");
        assert.deepEqual(await browser.execute(() => window.__comndSmoke.overlaps(".nav-panel")), [],
          "Small window: nav panel controls overlap");
        assertNothingClipped(await browser.execute(() => window.__comndSmoke.clipped("body")),
          "Small window: a control is clipped");
        assert.deepEqual(await browser.execute(() => window.__comndSmoke.overlaps("body")), [],
          "Small window: controls overlap");
        const labelBox = await browser.execute((id) => {
          const label = document.querySelector(`.nav-host-row[data-host-id="${id}"] .nav-item-label`);
          const row = document.querySelector(`.nav-host-row[data-host-id="${id}"]`);
          if (!label || !row) return null;
          const a = label.getBoundingClientRect();
          const b = row.getBoundingClientRect();
          return {
            left: a.left,
            right: a.right,
            rowLeft: b.left,
            rowRight: b.right,
            text: label.textContent,
            truncated: label.scrollWidth > label.clientWidth + 1,
          };
        }, hosts[0].id);
        assert(labelBox, "Small window: the long-named host is not rendered in the nav panel");
        assert(
          labelBox.left >= labelBox.rowLeft - 1 && labelBox.right <= labelBox.rowRight + 1,
          `Small window: the long host name overflows its row `
          + `(${labelBox.left}-${labelBox.right} inside ${labelBox.rowLeft}-${labelBox.rowRight})`,
        );
        // Issue #100 acceptance criterion 2: a long host name is fully visible;
        // the nav scrolls to it rather than ellipsising it (ADR 024).
        assert(
          labelBox.text.length >= 24 && !labelBox.truncated,
          `Small window: the ${labelBox.text.length}-character host name is truncated `
          + `(${labelBox.text})`,
        );

        // A dialog taller than the window must scroll, not clip its controls.
        await openNavSection(browser, "replay");
        await actOn(browser, '.nav-item[data-sub-id="manage"]');
        await actOn(browser, ".rsm-add");
        await waitForSelector(browser, ".modal-panel", "Small window: the replay save dialog did not render");
        const panel = await browser.execute(() => {
          const element = document.querySelector(".modal-panel");
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return {
            overflowY: style.overflowY,
            name: window.__comndSmoke.nameOf(element),
            top: rect.top,
            bottom: rect.bottom,
            viewportHeight: window.innerHeight,
          };
        });
        assert(panel.name.length > 0, "Dialog overflow: the dialog has no accessible name");
        assert(
          panel.top >= -1 && panel.bottom <= panel.viewportHeight + 1,
          `Dialog overflow: the dialog does not fit the window `
          + `(${Math.round(panel.top)}-${Math.round(panel.bottom)} in ${panel.viewportHeight}px)`,
        );
        assertNothingClipped(await browser.execute(() => window.__comndSmoke.clipped(".modal-panel")),
          "Dialog overflow: the dialog clips a control");
        assert.deepEqual(await browser.execute(() => window.__comndSmoke.overlaps(".modal-panel")), [],
          "Dialog overflow: dialog controls overlap");

        // The replay dialog is short, so its content is lengthened: the scroll
        // path has to hold whether or not this particular dialog overflows.
        const forced = await browser.execute(() => {
          const element = document.querySelector(".modal-panel");
          const spacer = document.createElement("div");
          spacer.id = "smoke-dialog-overflow";
          // The replay dialog is a flex column, so the spacer has to refuse to
          // shrink or it contributes no height at all.
          spacer.style.flex = "0 0 auto";
          spacer.style.height = "2000px";
          element.appendChild(spacer);
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return {
            scrollHeight: element.scrollHeight,
            clientHeight: element.clientHeight,
            overflowY: style.overflowY,
            top: rect.top,
            bottom: rect.bottom,
            viewportHeight: window.innerHeight,
          };
        });
        assert(
          forced.scrollHeight > forced.clientHeight,
          `Dialog overflow: the dialog does not scroll its content `
          + `(${forced.scrollHeight}px of content in ${forced.clientHeight}px)`,
        );
        assert(
          forced.overflowY === "auto" || forced.overflowY === "scroll",
          `Dialog overflow: the dialog's content is taller than it but overflow-y is ${forced.overflowY}`,
        );
        assert(
          forced.top >= -1 && forced.bottom <= forced.viewportHeight + 1,
          `Dialog overflow: the dialog grew past the window instead of scrolling `
          + `(${Math.round(forced.top)}-${Math.round(forced.bottom)} in ${forced.viewportHeight}px)`,
        );
        const scrolled = await browser.execute(() => {
          const element = document.querySelector(".modal-panel");
          element.scrollTop = element.scrollHeight;
          const atEnd = element.scrollTop > 0;
          element.scrollTop = 0;
          const box = element.getBoundingClientRect();
          const cancel = element.querySelector("#rsv-cancel")?.getBoundingClientRect();
          return {
            atEnd,
            boxTop: box.top,
            boxBottom: box.bottom,
            cancelTop: cancel?.top ?? null,
            cancelBottom: cancel?.bottom ?? null,
          };
        });
        assert(scrolled.atEnd, "Dialog overflow: the dialog did not scroll to its end");
        assert(
          scrolled.cancelTop !== null
            && scrolled.cancelTop >= scrolled.boxTop - 1
            && scrolled.cancelBottom <= scrolled.boxBottom + 1,
          "Dialog overflow: the dialog's actions are not reachable after scrolling "
          + `(${Math.round(scrolled.cancelTop ?? -1)}-${Math.round(scrolled.cancelBottom ?? -1)} `
          + `outside ${Math.round(scrolled.boxTop)}-${Math.round(scrolled.boxBottom)})`,
        );
        await pressEscape(browser);
        await browser.waitUntil(
          async () => browser.execute(() => !document.querySelector(".modal-panel")),
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "Dialog overflow: Escape did not close the dialog" },
        );

        // The nav panel is resizable (ADR 024) and keyboard-first: the splitter
        // has to answer the arrow keys and hold its documented 180px floor.
        const splitter = () => browser.execute(() => {
          const handle = document.querySelector(".nav-resizer");
          const nav = document.querySelector(".app-nav");
          return {
            present: !!handle,
            now: handle ? Number(handle.getAttribute("aria-valuenow")) : null,
            min: handle ? Number(handle.getAttribute("aria-valuemin")) : null,
            max: handle ? Number(handle.getAttribute("aria-valuemax")) : null,
            role: handle ? handle.getAttribute("role") : null,
            orientation: handle ? handle.getAttribute("aria-orientation") : null,
            focused: handle === document.activeElement,
            width: nav ? nav.getBoundingClientRect().width : 0,
          };
        });
        const splitterStart = await splitter();
        assert(splitterStart.present, "Nav resize: the nav panel has no resize handle");
        assert.equal(splitterStart.role, "separator",
          "Nav resize: the resize handle is not exposed as a separator");
        assert.equal(splitterStart.orientation, "vertical",
          "Nav resize: the resize handle does not say which axis it resizes");
        await browser.execute(() => document.querySelector(".nav-resizer").focus());
        await browser.keys("\uE014");
        await browser.waitUntil(
          async () => {
            const state = await splitter();
            return state.focused && state.now > splitterStart.now;
          },
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: `Nav resize: ArrowRight did not widen the nav panel from ${splitterStart.now}px`,
          },
        );
        const splitterRight = await splitter();
        await browser.keys("\uE012");
        await browser.waitUntil(
          async () => (await splitter()).now === splitterStart.now,
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: `Nav resize: ArrowLeft did not narrow the nav panel back from ${splitterRight.now}px`,
          },
        );
        await browser.keys("\uE011");
        await browser.waitUntil(
          async () => (await splitter()).now === 180,
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "Nav resize: Home did not move the nav panel to its 180px floor",
          },
        );
        const splitterMin = await splitter();
        assert.equal(splitterMin.min, 180,
          `Nav resize: the handle advertises a ${splitterMin.min}px floor, not 180px`);
        assert(
          Math.abs(splitterMin.width - 180) <= 2,
          `Nav resize: the nav panel did not follow its handle to the floor (${Math.round(splitterMin.width)}px)`,
        );
        await browser.keys("\uE010");
        await browser.waitUntil(
          async () => (await splitter()).now === splitterMin.max,
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: `Nav resize: End did not move the nav panel to its ${splitterMin.max}px ceiling`,
          },
        );
        const splitterMax = await splitter();
        assert(
          Math.abs(splitterMax.width - splitterMax.now) <= 2,
          `Nav resize: the nav panel did not follow its handle to the ceiling `
          + `(${Math.round(splitterMax.width)}px, handle says ${splitterMax.now}px)`,
        );

        // The title bar now spans only the content column, so the global
        // search has to size against the bar rather than the viewport. This is
        // the narrowest supported window with the nav at its ceiling, which is
        // the tightest bar the app can produce: the old 100vw cap ran the box
        // under the window controls at exactly this point.
        const fit = await browser.execute(() => {
          const box = (sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const b = el.getBoundingClientRect();
            return { left: b.left, right: b.right, width: b.width };
          };
          return {
            bar: box(".title-bar"),
            search: box(".title-bar-search"),
            controls: box(".title-bar-controls"),
          };
        });
        assert(fit.search && fit.controls,
          "Title bar fit: the search box or the window controls did not render");
        assert(
          fit.search.right <= fit.controls.left - 1,
          `Title bar fit: the global search runs under the window controls `
          + `(search ends at ${Math.round(fit.search.right)}, `
          + `controls start at ${Math.round(fit.controls.left)})`,
        );
        assert(
          fit.search.left >= fit.bar.left - 1 && fit.search.right <= fit.bar.right + 1,
          `Title bar fit: the global search overflows the title bar `
          + `(${Math.round(fit.search.left)}-${Math.round(fit.search.right)} `
          + `inside ${Math.round(fit.bar.left)}-${Math.round(fit.bar.right)})`,
        );
        assert(
          fit.search.width >= 140,
          `Title bar fit: the global search collapsed to ${Math.round(fit.search.width)}px`,
        );

        // Keyboard steps must read the stored target, not the 160ms animated
        // width. The harness's determinism stylesheet kills transitions, so
        // drop it for this last check and prove two presses in a row accumulate
        // 2 x 16px instead of both measuring an intermediate frame. Separate
        // key commands, because WebKitGTK coalesces identical keys sent in one
        // keys() call; the 25ms gap is far shorter than the transition, so a
        // step that read the rendered width still lands mid-animation.
        await browser.execute(() =>
          document.getElementById("comnd-smoke-no-transitions")?.remove());
        await browser.execute(() => document.querySelector(".nav-resizer")?.focus());
        await browser.keys(["\uE011"]);
        await browser.waitUntil(
          async () => (await splitter()).now === 180,
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "Nav resize: Home did not return the nav panel to 180px",
          },
        );
        await browser.keys(["\uE014"]);
        await pause(25);
        await browser.keys(["\uE014"]);
        await browser.waitUntil(
          async () => (await splitter()).now === 212,
          {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "Nav resize: two ArrowRight presses did not accumulate 2 x 16px "
              + "(the step was computed from the animated width, not the target)",
          },
        );
      },
    },
    {
      name: "netbox-configure-dialog",
      async run(browser, dataDir) {
        await installSmokeHelpers(browser);
        await configureNetbox(browser);
        await installSmokeHelpers(browser);
        await syncNetbox(browser, /^Synced/);

        // NetBox hosts appear in the nav panel after the sync; the configure
        // dialog is opened from the row's context menu. Devices land in a
        // synthetic `__netbox__` group below All Hosts, so expand both.
        const netboxRow = () => browser.execute(() =>
          document.querySelector('.nav-host-row[data-host-id^="netbox:"]')?.dataset.hostId ?? null);
        if (!(await netboxRow())) {
          await expandNavGroup(browser, "__all__");
          await browser.waitUntil(
            async () => browser.execute(() =>
              !!document.querySelector('.nav-group-row[data-group-id^="__netbox__"]')),
            {
              timeout: WAIT_MS,
              interval: 100,
              timeoutMsg: "NetBox configure: the sync produced no NetBox group in the nav panel",
            },
          );
          await expandNavGroup(browser, "__netbox__");
          await browser.waitUntil(async () => !!(await netboxRow()), {
            timeout: WAIT_MS,
            interval: 100,
            timeoutMsg: "NetBox configure: the sync produced no NetBox host row in the nav panel",
          });
        }
        const hostId = await netboxRow();

        // Focus the row's own button first: it is the invoking element the
        // dialog must hand focus back to, and it is the keyboard tab stop. The
        // contextmenu event is dispatched because Shift+F10 support differs
        // between the WebKit and WebView2 drivers; everything after that is
        // real key input, so the menu's own keyboard handling opens the dialog.
        await browser.execute((id) => {
          const row = document.querySelector(`.nav-host-row[data-host-id="${id}"]`);
          const button = row?.querySelector(".nav-item");
          if (!row || !button) throw new Error(`no nav row for ${id}`);
          button.focus();
          row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 120, clientY: 240 }));
        }, hostId);
        await waitForSelector(browser, '.ctx-item[data-action="configure"]',
          "NetBox configure: the context menu did not open");
        const menuFocus = await browser.execute(() => {
          const menu = document.querySelector("#nav-context-menu");
          const first = menu?.querySelector(".ctx-item:not(.ctx-disabled)");
          const active = document.activeElement;
          return {
            ok: !!first && active === first,
            menu: !!menu,
            first: first?.textContent?.trim() ?? null,
            active: `${active?.tagName?.toLowerCase() ?? "?"}${active?.id ? `#${active.id}` : ""}`
              + `${active?.className ? `.${String(active.className).trim().split(/\s+/).join(".")}` : ""}`
              + ` (${(active?.textContent ?? "").trim().slice(0, 40)})`,
          };
        });
        assert(
          menuFocus.ok,
          `NetBox configure: opening the context menu must move focus to its first item `
          + `(menu ${menuFocus.menu ? `present, first item ${JSON.stringify(menuFocus.first)}` : "missing"}; `
          + `focus is on ${menuFocus.active})`,
        );
        let reached = false;
        for (let step = 0; step < 12; step += 1) {
          reached = await browser.execute(() =>
            document.activeElement?.dataset?.action === "configure");
          if (reached) break;
          await browser.action("key").down("\uE015").up("\uE015").perform();
        }
        assert(reached, "NetBox configure: ArrowDown never reached the Configure menu item");
        await browser.action("key").down("\uE007").up("\uE007").perform();
        await waitForSelector(browser, "#nb-cfg-title", "NetBox configure: the dialog did not render");

        assert.deepEqual(await browser.execute(() => window.__comndSmoke.unnamed(".modal-panel")), [],
          "NetBox configure: the dialog has controls with no accessible name");
        await assertModalTrap(browser, ".modal-panel", "NetBox configure", {
          expectedControls: [
            "input.form-input",
            "input.form-input",
            "input",
            "textarea.form-input",
            // Off by default, so only the legacy-SSH master is focusable; the
            // four sub-toggles are disabled until it is turned on.
            "input#nb-cfg-legacy-enabled.settings-switch",
            "button#nb-cfg-cancel.btn-text",
            "button.btn-primary",
          ],
        });

        const legacyState = () => browser.execute(() => {
          const ids = ["enabled", "kex", "group1", "mac", "cipher"];
          const els = Object.fromEntries(ids.map((id) => [
            id,
            document.querySelector(`#nb-cfg-legacy-${id}`),
          ]));
          return {
            present: ids.every((id) => !!els[id]),
            enabled: els.enabled?.checked ?? null,
            subs: ["kex", "group1", "mac", "cipher"].map((id) => ({
              checked: els[id]?.checked ?? null,
              disabled: els[id]?.disabled ?? null,
            })),
          };
        });

        const legacyOff = await legacyState();
        assert(legacyOff.present, "NetBox configure: the legacy SSH fieldset did not render");
        assert.equal(legacyOff.enabled, false,
          "NetBox configure: legacy SSH must be off by default");
        assert.deepEqual(legacyOff.subs.map((sub) => sub.disabled), [true, true, true, true],
          "NetBox configure: the legacy SSH sub-toggles must be disabled while the master is off");

        await browser.execute(() =>
          document.querySelector("#nb-cfg-legacy-enabled")?.click());
        const legacyOn = await legacyState();
        assert.equal(legacyOn.enabled, true,
          "NetBox configure: the legacy SSH master must turn on");
        for (const sub of legacyOn.subs) {
          assert(sub.checked && !sub.disabled,
            "NetBox configure: an enabled legacy SSH master must check and enable every "
            + `sub-toggle (${JSON.stringify(legacyOn.subs)})`);
        }

        // Leave the dialog as it opened so Escape only dismisses it.
        await browser.execute(() =>
          document.querySelector("#nb-cfg-legacy-enabled")?.click());

        await pressEscape(browser);
        await browser.waitUntil(
          async () => browser.execute(() => !document.querySelector(".modal-panel")),
          { timeout: WAIT_MS, interval: 100, timeoutMsg: "NetBox configure: Escape did not close the dialog" },
        );
        assert(
          await browser.execute((id) => {
            const button = document.querySelector(`.nav-host-row[data-host-id="${id}"] > .nav-item`);
            return !!button && document.activeElement === button;
          }, hostId),
          "NetBox configure: closing the dialog must restore focus to the nav row that opened it",
        );
      },
    },
    {
      name: "failure-clarity",
      // Asserts on the byte-comparison helper itself; booting an app for it
      // would cost a full launch to test no app behaviour.
      needsApp: false,
      run() {
        let message = "";
        try {
          assertBytes([], [0x09], "Tab passthrough: expected 0x09 at mock");
        } catch (error) {
          message = error.message;
        }
        assert.match(message, /Tab passthrough: expected 0x09 at mock/);
      },
    },
    {
      name: "isolation-cleanup",
      expectedFailure: /forced cleanup probe/,
      async run(browser, dataDir) {
        await invoke(browser, "test_smoke_server", { rejectAuth: false, muteOutput: false });
        assert(existsSync(dataDir), "Isolation: per-scenario app data directory should exist");
        throw new Error("forced cleanup probe");
      },
    },
  ];

  // A mutation run boots the same app with COMND_SMOKE_MUTATION set and drives
  // only the scenario that regression is supposed to break. The expected
  // failure must name the assertion and carry proof that the frontend (or, for
  // ssh_send, the app) applied the mutation, so a broken seam cannot pass
  // silently. Every requested category runs here, in one process after one
  // build, so proving all seven costs seven scenario boots rather than seven
  // full `tauri build` runs.
  if (mutationCategories) {
    const failures = await runMutations(tests, parseJobs(process.argv));
    if (failures.length) throw new Error(failures.join("\n"));
    return;
  }

  await runSuite(tests, { ...sshSuite, jobs: parseJobs(process.argv) });
}

/**
 * Prove each requested mutation category, `jobs` at a time.
 *
 * Categories are as independent as scenarios are (own app, data directory and
 * display), and each still has to fail on its own named assertion.
 */
async function runMutations(tests, jobs) {
  const results = new Array(mutationCategories.length);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= mutationCategories.length) return;
      try {
        results[index] = { ok: true, ...(await runMutation(mutationCategories[index], tests)) };
      } catch (error) {
        results[index] = { ok: false, error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(jobs, mutationCategories.length) }, worker));

  const failures = [];
  for (const result of results) {
    if (result.ok) {
      console.log(`PASS ${result.name} — ${result.expected}`);
    } else {
      failures.push(result.error.message);
      console.error(`FAIL ${result.error.message}`);
    }
  }
  return failures;
}

/** Prove one mutation category breaks exactly the scenario it is meant to. */
async function runMutation(category, tests) {
  const suite = mutationSuite(category);
  try {
    if (category === "ssh_send") {
      return {
        name: "mutation-check",
        expected: (await runCase({
          name: "mutation-check",
          // The app drops input at ssh_send, so the mock never receives the
          // command and waitForBytes fails first. That failure alone is not
          // enough: the app must also report a non-zero drop count, otherwise a
          // frontend that never reaches ssh_send would satisfy the check. This
          // must not match the old muteOutput failure (expected remote echo
          // exactly once) either, so a passing unmutated run cannot satisfy it.
          expectedFailure: /Command round-trip: Mock host did not receive \d+ bytes; mock received 0 bytes[\s\S]*mutation activation: ssh_send dropped [1-9]\d* bytes/,
          run: async (browser, dataDir) => {
            try {
              await commandRoundTrip(browser, dataDir);
            } catch (error) {
              throw new Error(`${error.message}; ${await mutationActivation(browser)}`);
            }
            throw new Error("Command round-trip: passed, but the mutation was supposed to drop input");
          },
        }, suite)).expected,
      };
    }

    const target = MUTATION_CASES[category];
    const scenario = tests.find((test) => test.name === target.scenario);
    assert(scenario, `mutation ${category} names an unknown scenario ${target.scenario}`);
    return {
      name: `mutation-${category}`,
      expected: (await runCase({
        name: `mutation-${category}`,
        expectedFailure: target.expectedFailure,
        run: async (browser, dataDir) => {
          try {
            await scenario.run(browser, dataDir);
          } catch (error) {
            throw new Error(`${error.message}; ${await categoryActivation(browser, category)}`);
          }
          throw new Error(
            `passed, but the ${category} mutation was supposed to break it; `
            + await categoryActivation(browser, category),
          );
        },
      }, suite)).expected,
    };
  } catch (error) {
    throw new Error(
      `mutation-${category === "ssh_send" ? "check" : category}: the ${category} regression was not proven active: `
      + error.message,
      { cause: error },
    );
  }
}

main().catch((error) => {
  console.error(error.stack ?? error);
  process.exit(1);
});
