import type { IDecoration, IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { eventApplies, getTerminalEvents, matchesEvent, type TerminalEventRule } from "./terminal-event-rules";

export interface TerminalEventItem {
  id: string;
  ruleId: string;
  name: string;
  color: string;
  text: string;
  line: number;
}

export interface EventsSnapshot {
  kind: "events";
  owner: string;
  enabled: boolean;
  query: string;
  /** Identity of the newest query edit applied, echoed so a panel can ignore
   *  a reply that belongs to an earlier edit. */
  queryId: string;
  filters: {
    id: string; name: string; color: string; checked: boolean; count: number;
    /** Created in this session from the event panel; never persisted. */
    temporary?: boolean;
  }[];
  items: TerminalEventItem[];
  total: number;
  selected: string | null;
}

/** Session-only text matches added from the panel. */
interface TemporaryEvent {
  id: string;
  text: string;
  color: string;
  visible: boolean;
}

/** Auto-assignment order; the first colour unused by saved rules and temporary events wins.
 *  The first eight match the built-in palette; the rest leave room for 16 temporary events. */
export const TEMPORARY_COLORS = [
  "#f87171", "#fbbf24", "#4ade80", "#38bdf8", "#a78bfa", "#f472b6", "#2dd4bf", "#fb923c",
  "#e879f9", "#c084fc", "#818cf8", "#60a5fa", "#22d3ee", "#34d399", "#a3e635", "#facc15",
  "#fda4af", "#fdba74", "#86efac", "#7dd3fc", "#d8b4fe", "#f9a8d4", "#99f6e4", "#fde68a",
];
export const TEMPORARY_LIMIT = 16;

function hslToHex(hue: number, saturation: number, lightness: number): string {
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const section = hue / 60;
  const secondary = chroma * (1 - Math.abs((section % 2) - 1));
  let red = 0;
  let green = 0;
  let blue = 0;
  if (section < 1) [red, green] = [chroma, secondary];
  else if (section < 2) [red, green] = [secondary, chroma];
  else if (section < 3) [green, blue] = [chroma, secondary];
  else if (section < 4) [green, blue] = [secondary, chroma];
  else if (section < 5) [red, blue] = [secondary, chroma];
  else [red, blue] = [chroma, secondary];
  const match = lightness - chroma / 2;
  return `#${[red, green, blue].map((channel) =>
    Math.round((channel + match) * 255).toString(16).padStart(2, "0")).join("")}`;
}

function generatedTemporaryColor(index: number): string {
  const hue = (index * 137.508) % 360;
  const saturation = 0.6 + (index % 4) * 0.08;
  const lightness = 0.5 + (Math.floor(index / 4) % 5) * 0.04;
  return hslToHex(hue, saturation, lightness);
}

let nextTemporary = 0;

interface EventLine {
  marker: IMarker;
  text: string;
  rules: TerminalEventRule[];
}

let nextOwner = 0;

/** Detection reads rendered normal-buffer lines, never SSH bytes or input text.
 * Markers own positions and lifetime; the renderer never emulates scrollback. */
export class TerminalEvents {
  private readonly owner = `events-${++nextOwner}`;
  private readonly lines = new Map<number, EventLine>();
  private readonly commands = new Set<IMarker>();
  private readonly decorations = new Map<string, IDecoration>();
  private readonly overrides = new Map<string, boolean>();
  private readonly listed = new Set<string>();
  private readonly temporary: TemporaryEvent[] = [];
  private readonly subscriptions: IDisposable[];
  private query = "";
  private queryId = "";
  private selected: string | null = null;
  private tail: IMarker | null = null;
  private progress: IMarker | null = null;
  private highlight: IDecoration | null = null;
  private highlightId: string | null = null;
  private highlightWidth = 0;
  private fullScan = true;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private dirty = true;
  private platform = "";
  private readonly settingsChanged = () => this.configure(this.platform);

  constructor(
    private readonly terminal: Pick<Terminal, "buffer" | "cols" | "options" | "registerMarker" | "registerDecoration" | "onWriteParsed" | "onResize" | "scrollToLine" | "scrollToBottom">,
    private readonly changed: () => void,
  ) {
    this.subscriptions = [
      terminal.onWriteParsed(() => this.schedule()),
      terminal.onResize(() => {
        this.invalidate();
        this.dirty = true;
        this.schedule();
      }),
    ];
    window.addEventListener("comnd:terminal-events", this.settingsChanged);
  }

  configure(platform: string): void {
    this.platform = platform;
    const config = getTerminalEvents();
    for (const rule of config.rules) {
      if (this.overrides.has(rule.id)) continue;
      this.overrides.set(rule.id, rule.visible);
      // Seeded for this session: a rule saved hidden starts absent from the
      // filter list, while one toggled off in a live session keeps its chip.
      if (rule.visible) this.listed.add(rule.id);
    }
    const ruleIds = new Set(config.rules.map((rule) => rule.id));
    for (const id of this.overrides.keys()) {
      if (ruleIds.has(id)) continue;
      this.overrides.delete(id);
      this.listed.delete(id);
    }
    this.dirty = true;
    for (const decoration of this.decorations.values()) decoration.dispose();
    this.decorations.clear();
    this.invalidate();
    const width = config.enabled ? 12 : 0;
    if ((this.terminal.options.overviewRuler?.width ?? 0) !== width) {
      this.terminal.options.overviewRuler = { width };
    }
    if (!config.enabled) this.clear();
    this.schedule();
    this.changed();
  }

  /** Called only after the input router chooses a real, non-secret submission.
   * Capture a position, not the typed value; text comes from remote echo. */
  noteCommand(): void {
    if (!getTerminalEvents().enabled || this.terminal.buffer.active.type !== "normal") return;
    const buffer = this.terminal.buffer.normal;
    let row = buffer.baseY + buffer.cursorY;
    while (row > 0 && buffer.getLine(row)?.isWrapped) row--;
    const marker = this.terminal.registerMarker(row - buffer.baseY - buffer.cursorY);
    this.commands.add(marker);
    marker.onDispose(() => this.commands.delete(marker));
  }

  /** Request a scan from row 0. A progress marker from an interrupted pass
   *  would otherwise resume after the rows this change needs re-read. */
  private invalidate(): void {
    this.fullScan = true;
    this.progress?.dispose();
    this.progress = null;
  }

  private schedule(): void {
    if (this.disposed || this.timer !== null || !getTerminalEvents().enabled) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.scan();
    }, 40);
  }

  private scan(): void {
    if (this.disposed || !getTerminalEvents().enabled || this.terminal.buffer.active.type !== "normal") return;
    const buffer = this.terminal.buffer.normal;
    const cursor = buffer.baseY + buffer.cursorY;
    let row = this.progress && !this.progress.isDisposed
      ? this.progress.line
      : this.fullScan ? 0 : Math.min(this.tail && !this.tail.isDisposed ? this.tail.line : 0, buffer.baseY);
    this.fullScan = false;
    this.progress?.dispose();
    this.progress = null;
    while (row > 0 && buffer.getLine(row)?.isWrapped) row--;
    const existing = new Map<number, EventLine>();
    for (const entry of this.lines.values()) {
      if (!entry.marker.isDisposed) existing.set(entry.marker.line, entry);
    }
    const commandRows = new Set([...this.commands].filter((marker) => !marker.isDisposed).map((marker) => marker.line));
    const rules = this.activeRules();
    const readLine = (line: number) => buffer.getLine(line)?.translateToString(!buffer.getLine(line + 1)?.isWrapped) ?? "";
    const end = row + 512;
    while (row < cursor && row < end) {
      const start = row;
      let text = readLine(row);
      while (row + 1 <= cursor && buffer.getLine(row + 1)?.isWrapped) {
        row++;
        text += readLine(row);
      }
      // The cursor's logical line is still being edited or received.
      if (row === cursor) { row = start; break; }
      const matched = rules.filter((rule) => matchesEvent(rule, text, commandRows.has(start)));
      const previous = existing.get(start);
      if (!matched.length) {
        previous?.marker.dispose();
      } else if (previous) {
        if (previous.text !== text || previous.rules.length !== matched.length
          || previous.rules.some((rule, index) => rule !== matched[index])) this.dirty = true;
        previous.text = text;
        previous.rules = matched;
      } else {
        const marker = this.terminal.registerMarker(start - cursor);
        const entry = { marker, text, rules: matched };
        this.lines.set(marker.id, entry);
        this.dirty = true;
        marker.onDispose(() => {
          this.lines.delete(marker.id);
          this.dirty = true;
          this.schedule();
        });
      }
      row++;
    }
    this.tail?.dispose();
    this.tail = this.terminal.registerMarker(row - cursor);
    if (row < cursor && row >= end) {
      this.progress = this.terminal.registerMarker(row - cursor);
      this.timer = setTimeout(() => { this.timer = null; this.scan(); }, 0);
      return;
    }
    if (this.dirty) this.refresh();
  }

  private visible(rule: TerminalEventRule): boolean {
    const temporary = this.temporary.find((entry) => entry.id === rule.id);
    return temporary ? temporary.visible : this.overrides.get(rule.id) ?? rule.visible;
  }

  /** Saved rules for this platform, plus this session's panel-created matches. */
  private activeRules(): TerminalEventRule[] {
    return [
      ...getTerminalEvents().rules.filter((rule) => eventApplies(rule, this.platform)),
      ...this.temporary.map((entry): TerminalEventRule => ({
        id: entry.id, name: entry.text, color: entry.color, type: "contains",
        values: [entry.text], platforms: ["*"], case_sensitive: false, visible: entry.visible,
      })),
    ];
  }

  /** First palette colour unused by any saved rule (on any platform) or temporary event. */
  private temporaryColor(): string {
    const used = new Set<string>();
    for (const rule of getTerminalEvents().rules) used.add(rule.color.toLowerCase());
    for (const entry of this.temporary) used.add(entry.color.toLowerCase());
    const paletteColor = TEMPORARY_COLORS.find((candidate) => !used.has(candidate));
    if (paletteColor) return paletteColor;
    for (let index = 0; ; index += 1) {
      const candidate = generatedTemporaryColor(index);
      if (!used.has(candidate)) return candidate;
    }
  }

  /** Add a literal text match for this session. Returns false when ignored. */
  addTemporary(owner: string, text: string): boolean {
    if (owner !== this.owner || !getTerminalEvents().enabled) return false;
    const value = text.trim().slice(0, 256);
    if (!value || this.temporary.length >= TEMPORARY_LIMIT) return false;
    if (this.temporary.some((entry) => entry.text.toLowerCase() === value.toLowerCase())) return false;
    const color = this.temporaryColor();
    this.temporary.push({ id: `temporary-${++nextTemporary}`, text: value, color, visible: true });
    this.invalidate();
    this.dirty = true;
    this.schedule();
    this.changed();
    return true;
  }

  /** Remove a panel-created match and everything it marked. */
  removeTemporary(owner: string, id: string): void {
    if (owner !== this.owner) return;
    const index = this.temporary.findIndex((entry) => entry.id === id);
    if (index < 0) return;
    this.temporary.splice(index, 1);
    this.dropRule(id);
    this.invalidate();
    this.dirty = true;
    this.refresh();
  }

  /** Drop one rule's decorations and retained matches after it no longer exists. */
  private dropRule(id: string): void {
    const suffix = `:${id}`;
    for (const [decorationId, decoration] of this.decorations) {
      if (!decorationId.endsWith(suffix)) continue;
      decoration.dispose();
      this.decorations.delete(decorationId);
    }
    for (const entry of [...this.lines.values()]) {
      const remaining = entry.rules.filter((rule) => rule.id !== id);
      if (remaining.length === entry.rules.length) continue;
      if (!remaining.length) entry.marker.dispose();
      else entry.rules = remaining;
    }
  }

  private items(): TerminalEventItem[] {
    if (!getTerminalEvents().enabled) return [];
    const query = this.query.toLowerCase();
    const items: TerminalEventItem[] = [];
    for (const entry of this.lines.values()) {
      if (entry.marker.isDisposed || !entry.text.toLowerCase().includes(query)) continue;
      for (const rule of entry.rules) {
        if (!this.visible(rule)) continue;
        items.push({
          id: `${entry.marker.id}:${rule.id}`, ruleId: rule.id, name: rule.name,
          color: rule.color, text: entry.text, line: entry.marker.line,
        });
      }
    }
    return items.sort((a, b) => a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  }

  /** Highlight the selected event's whole line, following it through reflow. */
  private syncHighlight(item: TerminalEventItem | undefined): void {
    const width = this.terminal.cols;
    if (!item) {
      this.highlight?.dispose();
      this.highlight = null;
      this.highlightId = null;
      return;
    }
    if (this.highlight && !this.highlight.isDisposed
      && this.highlightId === item.id && this.highlightWidth === width) return;
    this.highlight?.dispose();
    this.highlight = null;
    this.highlightId = item.id;
    this.highlightWidth = width;
    const marker = this.lines.get(Number(item.id.split(":")[0]))?.marker;
    if (!marker) return;
    const decoration = this.terminal.registerDecoration({ marker, x: 0, width, layer: "top" });
    if (!decoration) return;
    decoration.onRender((element) => element.classList.add("terminal-event-highlight"));
    this.highlight = decoration;
  }

  private refresh(): void {
    this.dirty = false;
    const items = this.items();
    const ids = new Set(items.map((item) => item.id));
    if (this.selected && !ids.has(this.selected)) this.selected = null;
    this.syncHighlight(this.selected ? items.find((item) => item.id === this.selected) : undefined);
    for (const [id, decoration] of this.decorations) {
      if (!ids.has(id)) { decoration.dispose(); this.decorations.delete(id); }
    }
    for (const item of items) {
      if (this.decorations.has(item.id)) continue;
      const markerId = Number(item.id.split(":")[0]);
      const marker = this.lines.get(markerId)?.marker;
      if (!marker) continue;
      const decoration = this.terminal.registerDecoration({
        marker,
        overviewRulerOptions: { color: item.color, position: item.ruleId === "commands" ? "left" : "right" },
      });
      if (decoration) this.decorations.set(item.id, decoration);
    }
    this.changed();
  }

  snapshot(): EventsSnapshot {
    const items = this.items();
    const temporaryIds = new Set(this.temporary.map((entry) => entry.id));
    const rules = this.activeRules();
    const counts = new Map<string, number>();
    for (const entry of this.lines.values()) {
      for (const rule of entry.rules) counts.set(rule.id, (counts.get(rule.id) ?? 0) + 1);
    }
    const selectedIndex = items.findIndex((item) => item.id === this.selected);
    const start = selectedIndex < 0 ? Math.max(0, items.length - 200) : Math.max(0, selectedIndex - 100);
    return {
      kind: "events", owner: this.owner, enabled: getTerminalEvents().enabled, query: this.query,
      queryId: this.queryId,
      filters: rules
        .filter((rule) => temporaryIds.has(rule.id) || this.listed.has(rule.id))
        .map((rule) => ({
          id: rule.id, name: rule.name, color: rule.color, checked: this.visible(rule),
          count: counts.get(rule.id) ?? 0, temporary: temporaryIds.has(rule.id) ? true : undefined,
        })),
      items: items.slice(start, start + 200), total: items.length, selected: this.selected,
    };
  }

  filter(owner: string, query: string, ruleId?: string, checked?: boolean, queryId?: string): void {
    if (owner !== this.owner) return;
    this.query = query.slice(0, 256);
    if (queryId !== undefined) this.queryId = queryId;
    if (ruleId && typeof checked === "boolean") {
      const temporary = this.temporary.find((entry) => entry.id === ruleId);
      if (temporary) temporary.visible = checked;
      else this.overrides.set(ruleId, checked);
    }
    this.refresh();
  }

  navigate(owner: string, target: string): void {
    if (owner !== this.owner) return;
    if (target === "latest") { this.terminal.scrollToBottom(); return; }
    const items = this.items();
    const current = items.findIndex((item) => item.id === this.selected);
    const index = target === "next"
      ? Math.min(items.length - 1, current + 1)
      : target === "previous" ? (current < 0 ? items.length - 1 : Math.max(0, current - 1))
      : items.findIndex((item) => item.id === target);
    const item = items[index];
    if (!item) return;
    this.selected = item.id;
    this.syncHighlight(item);
    this.terminal.scrollToLine(Math.max(0, item.line - 2));
    this.changed();
  }

  private clear(): void {
    for (const decoration of this.decorations.values()) decoration.dispose();
    this.decorations.clear();
    for (const entry of [...this.lines.values()]) entry.marker.dispose();
    this.lines.clear();
    for (const marker of [...this.commands]) marker.dispose();
    this.commands.clear();
    this.tail?.dispose();
    this.tail = null;
    this.selected = null;
    this.highlight?.dispose();
    this.highlight = null;
    this.highlightId = null;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    window.removeEventListener("comnd:terminal-events", this.settingsChanged);
    for (const subscription of this.subscriptions) subscription.dispose();
    this.progress?.dispose();
    this.clear();
  }
}
