import defaults from "./terminal-event-defaults.json";

export interface TerminalEventRule {
  id: string;
  name: string;
  color: string;
  type: "command" | "contains" | "prefix";
  values: string[];
  platforms: string[];
  case_sensitive: boolean;
  visible: boolean;
}

export interface TerminalEventConfig {
  enabled: boolean;
  rules: TerminalEventRule[];
}

export function defaultTerminalEvents(): TerminalEventConfig {
  return {
    enabled: defaults.enabled,
    rules: defaults.rules.map((rule) => ({
      ...rule,
      type: rule.type === "command" ? "command" : rule.type === "prefix" ? "prefix" : "contains",
      values: [...rule.values],
      platforms: [...rule.platforms],
    })),
  };
}

let config = defaultTerminalEvents();

export function getTerminalEvents(): TerminalEventConfig {
  return config;
}

export function applyTerminalEvents(next: TerminalEventConfig): void {
  if (JSON.stringify(config) === JSON.stringify(next)) return;
  config = structuredClone(next);
  window.dispatchEvent(new CustomEvent("comnd:terminal-events"));
}

export function eventApplies(rule: TerminalEventRule, platform: string): boolean {
  return rule.platforms.includes("*") || rule.platforms.includes(platform);
}

export function matchesEvent(rule: TerminalEventRule, text: string, command: boolean): boolean {
  if (rule.type === "command") return command;
  if (command) return false;
  const source = rule.case_sensitive ? text : text.toLowerCase();
  return rule.values.some((value) => {
    const needle = rule.case_sensitive ? value : value.toLowerCase();
    return rule.type === "prefix" ? source.startsWith(needle) : source.includes(needle);
  });
}

export function validateEventRule(rule: TerminalEventRule, rules: readonly TerminalEventRule[]): string | null {
  if (!rule.name.trim() || rule.name.length > 40) return "Enter an event name of 1 to 40 characters.";
  if (rules.some((other) => other.id !== rule.id && other.name.trim().toLowerCase() === rule.name.trim().toLowerCase())) {
    return "An event with that name already exists.";
  }
  if (!/^#[\da-f]{6}$/i.test(rule.color)) return "Choose a valid event color.";
  if (!rule.platforms.length) return "Choose at least one platform, or All platforms.";
  if (!rule.values.length || rule.values.length > 64 || rule.values.some((value) => !value.trim() || value.length > 256)) {
    return "Enter 1 to 64 match values, each at most 256 characters.";
  }
  return null;
}
