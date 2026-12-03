# Suggestion Engine

## Behaviour

* Triggers as user types in the terminal input line
* Queries the local knowledge base filtered by: platform ID + OS version + **current CLI mode**
* Shows top N matching commands as ghost text (accept with Tab) or dropdown (navigate with arrow keys)
* Side panel (when open) updates in real time to show detail of the highlighted suggestion
* Suggestions are prefix-matched and ranked by frequency/relevance (simple scoring, no ML)

## Mode Detection (MVP)

The terminal monitors each line of output and parses the prompt to determine current CLI mode. Mode is used to filter suggestions to only those valid for the current context.

**Cisco IOS / IOS-XE prompt patterns:**

| Prompt pattern | Mode |
|----------------|------|
| `hostname>`    | user-exec |
| `hostname#`    | privileged-exec |
| `hostname(config)#` | global-config |
| `hostname(config-if)#` | interface-config |
| `hostname(config-router)#` | routing-config |
| `hostname(config-line)#` | line-config |

**Cisco NX-OS prompt patterns:**

| Prompt pattern | Mode |
|----------------|------|
| `hostname#`    | privileged-exec |
| `hostname(config)#` | global-config |
| `hostname(config-if)#` | interface-config |
| `hostname(config-router)#` | routing-config |

**F5 BIG-IP TMOS prompt patterns:**

| Prompt pattern | Mode |
|----------------|------|
| `user@(hostname)(cfg-sync ...)(/partition)(tmos)#`, e.g. `root@(LAB-F5)(cfg-sync In Sync)(Active)(/Common)(tmos)#` | tmsh root |
| `user@(hostname)(cfg-sync ...)(tmos.ltm)#` | ltm context |
| `user@(hostname)(cfg-sync ...)(tmos.net)#` | net context |
| `user@(hostname)(cfg-sync ...)(tmos.sys)#` | sys context |
| `hostname:~$`, `[user@hostname:Active:...] #`, the same bracketed prompt with a working directory (`... ~ #`, `... /var/log #`, `[user@host:Active:In Sync] config`), or that working directory without a `#`/`$` marker | bash shell |

F5 prompt parsing is more complex — the prompt contains cluster sync state, partition, and context path. MVP approach: match on the `(tmos` substring to detect tmsh vs bash, and extract the context path (e.g. `.ltm`, `.net`) for mode filtering. Exact regex defined in `index.yaml`. The bracketed bash identity may contain a space (`Active:In Sync`), the working directory may follow with or without a `#`/`$` marker, and the tmsh prompt may carry the full `(host)(cfg-sync ...)(partition)(context)(tmos)#` chain. Both patterns accept those forms, so the reported `[root@LAB-F5:Active:In Sync] config` and `root@(LAB-F5)(cfg-sync In Sync)(Active)(/Common)(tmos)#` prompts confirm their mode. Because a markerless working directory has no delimiter before typed input (`config` plus `ls` reads as `configls`), the detector treats a line that extends the last matched prompt as echoed input, not a new prompt.

**Linux bash:**

Bash prompts are user-configurable (`PS1`) and cannot be reliably parsed for mode. MVP approach:

* Default mode: `shell` (all commands shown)
* No sub-mode detection (e.g. inside vim, python REPL, etc.)
* Pagers and full-screen programs suppress suggestions. Pager footers (`--More--`, `---(more)---`, `(END)`, `:`) and xterm's alternate buffer are detected without prompt patterns; a non-alt-screen pager clears at the learned or conventional bash prompt on the next idle tick.
* If the app detects a non-prompt interactive context (rapid output, no recognisable prompt), the 2 s passthrough fallback suppresses suggestions on platforms with prompt patterns. It never arms on bash.

Other platforms define their own prompt patterns in `index.yaml`. A platform that defines prompt patterns starts with no confirmed mode until its first prompt matches, so suggestions are unfiltered (all commands for the platform) in the meantime. `default_mode` applies only to a platform that defines no prompt patterns (for example linux-bash ships `prompt_patterns: {}`), where it is the platform's only mode rather than a guess. See ADR-028.

## Suggestion UI

Two independent, persisted switches control the two suggestion surfaces:

* **Command suggestions** (`comnd-suggestions`) — auto-show the dropdown while typing.
  Off by default. Toggled by the **Command suggestions** item in the session tab bar's
  controls menu or `Ctrl+Space`. `Ctrl+Space` flips this switch only.
* **Inline ghost text** (`comnd-ghost-text`) — draw the inline completion. Off on a clean
  profile; on for a profile that already carried Comnd data when the switch was introduced,
  so the previous always-on behaviour survives the upgrade. Toggled only by the **Inline
  ghost text** item in the controls menu; it has no keyboard shortcut.

That yields three visible states (plus neither):

| Command suggestions | Inline ghost text | What appears |
|---|---|---|
| off | off | nothing — typing runs with no suggestion UI |
| off | on | ghost text only |
| on | off | dropdown only |
| on | on | ghost text plus the dropdown |

Both switches apply to every open session immediately and persist across a restart.

**Ghost text**

* Top matching command appears as greyed-out text inline after the cursor
* Accept with `Tab` (whole remainder) or `Alt+→` (next word only); variable
  placeholders (`<...>`) are hints, not completable — both keys pass through
* With ghost text off nothing is drawn inline: not while typing, not while the
  dropdown selection moves, and `Alt+→` passes through to the remote

**Dropdown**

* When enabled, shows top N matches as a popup list anchored to the cursor automatically while typing:
  below the cursor line, flipping above it when there is not enough room below
* The horizontal anchor is a preference (Settings → Terminal → **Suggestion box position**):
  follow the cursor column (default) or stay fixed at the terminal's left edge; the vertical
  placement is the same either way
* Navigate with arrow keys, accept with `Tab` or `Enter`: both place the highlighted
  row's completion on the terminal without submitting, even when nothing is left to
  insert. `Enter` with no dropdown open submits to the remote, so a second `Enter`
  sends the accepted line
* Click a row to accept it; focus returns to the terminal for the next keystroke
* Dismiss with `Escape`; switching the toggle off hides it immediately
* The dropdown is independent of ghost text: it opens, navigates and accepts with ghost
  text off. `Tab` then accepts the highlighted row, or passes through when no row is shown

Both surfaces update in real time as the user types, filtered by platform + version + current mode.

## Interactive Programs

Suggestions are hidden while an interactive program owns the terminal:

* **Pager** — a rendered footer (`--More--`, Junos `---(more)---`, `(END)`, or the `less` colon) suppresses ghost text, the dropdown, and the side panel detail. The panel shows its placeholder instead.
* **Full screen** — xterm's alternate buffer suppresses the same three surfaces for `top`, `nano`, `vim`, `less` and any other program that switches buffers.

Keystrokes are never swallowed to hide a suggestion. Space and Enter still reach the pager exactly once, and Tab and Ctrl+W keep their context-sensitive and pass-through meanings. A prompt clears pager suppression; full-screen suppression clears when xterm leaves the alternate buffer (a prompt-shaped line inside the program does not), and a non-alt-screen pager on bash clears at the learned or conventional prompt. If detection is wrong, `Mod+Shift+S` (terminal-scope **Resume suggestions**, rebindable) drops the suppression for the current context without discarding the typed line. See ADR-029.

## Suggestion Sources (MVP)

* Local knowledge base only
* Filtered by: platform ID + OS version (or all versions if unspecified)
* Prefix commands (`sudo` on linux, `tmsh` from F5 bash): input like `sudo systemctl ...` / `tmsh list ltm ...` strips the prefix and suggests the inner command from the prefix's unlocked modes. Bare prefix with no inner match falls back to the prefix command's own entry. See docs/specs/06-knowledge-base.md § Prefix Commands.

## Suggestion Sources (Post-MVP)

* Command history (per host)
* AI/LLM layer (optional, user-enabled)
