/**
 * ANSI color palette for terminal output highlighting.
 *
 * Maps semantic color names (used in highlight-rules.ts) to ANSI SGR codes.
 * These are FIXED constants — they go into the byte stream as ANSI escape
 * codes, not CSS variables. Chosen for contrast on both dark (#0F172A) and
 * light (#F8FAFC) terminal themes.
 *
 * See docs/plans/plan-terminal-output-highlighting.md.
 */

export type AnsiColor =
  | "cyan"
  | "green"
  | "red"
  | "orange"
  | "yellow"
  | "blue"
  | "magenta"
  | "muted"
  | "bold";

export const ANSI_CODES: Record<AnsiColor, string> = {
  cyan:    "38;5;51",
  green:   "38;5;34",
  red:     "38;5;196",
  orange:  "38;5;208",
  yellow:  "38;5;220",
  blue:    "38;5;33",
  magenta: "38;5;141",
  muted:   "38;5;245",
  bold:    "1",
};

export const ANSI_RESET = "\x1b[0m";

export function colorize(text: string, color: AnsiColor): string {
  return `\x1b[${ANSI_CODES[color]}m${text}${ANSI_RESET}`;
}

/** Every colour that has a decoration equivalent ("bold" does not). */
export type DecorationColor = Exclude<AnsiColor, "bold">;

const XTERM_256_STEPS = [0, 95, 135, 175, 215, 255] as const;

/** Canonical xterm 256-colour palette → #RRGGBB. Indexes 0-15 are theme-defined and never used here. */
function xterm256Hex(index: number): string | null {
  if (index >= 16 && index <= 231) {
    const n = index - 16;
    const r = XTERM_256_STEPS[Math.floor(n / 36)];
    const g = XTERM_256_STEPS[Math.floor((n % 36) / 6)];
    const b = XTERM_256_STEPS[n % 6];
    return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`.toUpperCase();
  }
  if (index >= 232 && index <= 255) {
    const v = 8 + (index - 232) * 10;
    const hex = v.toString(16).padStart(2, "0");
    return `#${hex}${hex}${hex}`.toUpperCase();
  }
  return null;
}

function ansi256Index(code: string): number | null {
  const match = /^\d+;\d+;(\d+)$/.exec(code);
  return match ? Number(match[1]) : null;
}

/**
 * #RRGGBB equivalents of ANSI_CODES, for decorations (which cannot take an
 * SGR code). Derived from the same 256-colour indexes so the retro window
 * paints the exact colours the forward path writes.
 */
export const DECORATION_COLORS: Record<DecorationColor, string> = (() => {
  const colors: Partial<Record<DecorationColor, string>> = {};
  for (const [name, code] of Object.entries(ANSI_CODES) as Array<[AnsiColor, string]>) {
    if (name === "bold") continue;
    const index = ansi256Index(code);
    const hex = index === null ? null : xterm256Hex(index);
    if (hex) colors[name] = hex;
  }
  return colors as Record<DecorationColor, string>;
})();
