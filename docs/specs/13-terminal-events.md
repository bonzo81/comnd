# Task: Terminal event explorer

## Goal

Show submitted commands and important output in an Events tab in the existing
side panel, with matching lines marked by xterm's native overview ruler.
Events belong to each open terminal's retained scrollback. Rules and settings
survive app restarts; detected events do not.

## Not doing

- No saved event history, regular expressions, or sample-output tester.
- No change to syntax highlighting, local echo, or input forwarding.
- No editor for the built-in User commands event.

## Rules

- Global enable switch, off by default. Turning it off keeps the saved rules.
- One event list. Each event applies to multiple platforms or All platforms.
- Add/edit modal: name, literal contains/prefix values, case-sensitive toggle
  (off by default), visible color swatches, platform assignments and default
  visibility. User commands has only its visibility toggle.
- Every other event can be deleted from the list. Deletion asks for
  confirmation, then removes the rule and its marks from open terminals.
- Session filters and text search update the event list and ruler together.
  Settings changes re-evaluate retained output without rewriting terminal text.
- The panel can add a temporary literal text match with an automatic color.
  Temporary matches live only for the open terminal's session: they are never
  written to configuration, and each has its own visibility toggle and remove
  control beside the saved event types. A session holds at most 16 temporary
  events; the panel disables the form and states the limit instead of ignoring
  a submission silently.
- Click an event to scroll to its source and highlight that whole line in the
  terminal, without replacing the user's own selection or clipboard.
- Show event-type filters above text search, directly above the matching count
  and event list. Do not show previous, next, or latest-output buttons.
- Reuse the app-wide dockable panel; it follows the active session in both homes.
- Use native xterm markers for event lifetime and buffer reflow. Expired
  scrollback removes events; alternate-screen content is not retained as history.
- Detect commands from rendered, confirmed command lines, never authentication
  responses or individual keystrokes. Do not send event processing over IPC on
  the keystroke path.
- Match existing settings, modal, keyboard and theme conventions. No new packages.
- Invalid rules or failed saves show an error and keep the previous settings.

## Done looks like

- [x] Literal matching, case sensitivity and platform assignments work --
  proof: focused matching tests.
- [x] User commands exclude authentication input; event lifetime follows
  scrollback, reflow and clear -- proof: terminal integration tests.
- [x] Rules survive restart; old configs retain the disabled default --
  proof: config round-trip and compatibility tests.
- [x] Modal edits can be cancelled; validation, platform tags and color
  swatches work; User commands has no editor -- proof: settings tests.
- [x] Filters/search synchronize the list and ruler; source navigation and
  active-session switching work in both panel homes -- proof: panel tests
  and real-app smoke coverage.
- [x] Panel opening still resizes the terminal, and keystrokes still reach
  SSH unchanged -- proof: existing smoke and relevant mutation checks.

## Known gaps (handed over deliberately)

Command events track submissions through Enter and clickable command examples.
Multi-line pastes that execute without a separate Enter are not classified as
command events. Output matching still applies to their rendered results.
