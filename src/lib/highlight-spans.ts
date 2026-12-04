/**
 * Shared rule matcher for output highlighting.
 *
 * One implementation serves both paths:
 *   - the forward path (`OutputHighlighter` gate + `RetroHighlighter.decorateRows`)
 *   - the retro path (`RetroHighlighter.apply`)
 * Both paint spans with decorations, so turning the feature off can dispose them.
 *
 * The overlap rule is the original one: rules run in ascending priority, and
 * the first rule to claim a span wins.
 */

import type { DecorationColor } from "./highlight-palette";
import type { HighlightRule } from "./highlight-rules";

export interface HighlightSpan {
  start: number;
  length: number;
  color: DecorationColor;
}

interface CompiledRule {
  regex: RegExp;
  color: DecorationColor;
  priority: number;
}

/** Bold has no decoration equivalent, so it never reaches the matcher. */
type PaintableRule = Omit<HighlightRule, "color"> & { color: DecorationColor };

function isPaintable(rule: HighlightRule): rule is PaintableRule {
  return rule.color !== "bold";
}

// Rules arrays are module constants (HIGHLIGHT_RULES), so a WeakMap keeps the
// compiled regexes alive only as long as the rules they came from. Compiling
// once removes the per-line allocation cost from the 2,000-row retro pass.
const compiledRules = new WeakMap<readonly HighlightRule[], CompiledRule[]>();

function compile(rules: readonly HighlightRule[]): CompiledRule[] {
  const cached = compiledRules.get(rules);
  if (cached) return cached;

  const compiled = rules
    // Bold cannot be painted by a decoration, and a rule kept in the set would
    // claim its span before the colour rules get a chance to match it.
    .filter(isPaintable)
    .map((rule) => ({
      regex: new RegExp(
        rule.pattern.source,
        rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`,
      ),
      color: rule.color,
      priority: rule.priority ?? 0,
    }))
    .sort((a, b) => a.priority - b.priority);

  compiledRules.set(rules, compiled);
  return compiled;
}

/**
 * Match a line against the rule set, returning non-overlapping spans in
 * ascending start order.
 */
export function matchLine(line: string, rules: readonly HighlightRule[]): HighlightSpan[] {
  if (rules.length === 0) return [];

  const claimed: Array<[number, number]> = [];
  const spans: HighlightSpan[] = [];

  for (const rule of compile(rules)) {
    const re = rule.regex;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      // First rule to claim an overlapping range wins.
      if (claimed.some(([cs, ce]) => start < ce && end > cs)) continue;
      claimed.push([start, end]);
      spans.push({ start, length: m[0].length, color: rule.color });
      if (m[0].length === 0) re.lastIndex++; // avoid zero-length loop
    }
  }

  spans.sort((a, b) => a.start - b.start);
  return spans;
}
