# 028. An unconfirmed CLI mode shows unfiltered suggestions

Date: 2026-12-03

Status: Proposed

## Context

`docs/specs/05-suggestion-engine.md:55` says: "If mode cannot be determined, suggestions default to showing all commands for the platform (unfiltered)." The code did not do this. `LineTracker.loadPatterns()` seeded `currentMode` from the platform's `default_mode` (`src/lib/line-tracker.ts`), and `terminal-view.ts` seeded `currentMode` and `SuggestionController.setMode()` from the same field after loading the index. Only a prompt match could change the mode, so an unrecognised prompt left the guess in place.

Issue #284 showed the cost. `knowledge-base/f5-tmos/index.yaml` sets `default_mode: tmsh`, and its bash pattern did not match a bash prompt carrying a working directory (`[admin@bigip1:Active:Standalone] ~ #`). The prompt went unrecognised, the mode stayed `tmsh`, and the dropdown offered bare tmsh commands that bash cannot run.

The `detectedMode` getter in `terminal-view.ts` already documented `""` before the first prompt, which the seed contradicted.

## Options considered

- **Keep seeding `default_mode`.** Status quo. Cost: an unrecognised prompt silently filters to a guessed mode, and the F5 bug is one instance of that failure; it also contradicts spec line 55.
- **Start unknown on every platform.** Cost: `linux-bash` ships `prompt_patterns: {}`, so it can never confirm a mode and would be permanently unfiltered; that removes the only mode signal from the platforms where detection is impossible by design.
- **Start unknown only where a prompt can be confirmed.** Chosen. A platform with prompt patterns starts unfiltered and is filtered only after a prompt match; a platform with no patterns keeps `default_mode`.

## Decision

When a platform defines `prompt_patterns` and none has matched, the mode is unknown and suggestions are unfiltered. `default_mode` applies only to platforms with no prompt patterns, where it is the platform's only mode rather than a guess. `default_mode` is not used as an initial hint on a platform that can detect prompts. The F5 bash and tmsh patterns are widened to the forms the device emits (a bracketed identity that may contain a space, an unmarked working directory; a multi-group `(tmos)#` chain), so both prompts confirm their mode.

## Consequences

- Easier: spec line 55 becomes true. A wrong or incomplete prompt pattern fails open (all commands) instead of failing closed to a mode the device is not in.
- Harder: the first detected prompt on every pattern-bearing platform is now a mode change from unknown. `stream-replay.test.ts` seeds its harness mode from `default_mode` and asserts `modeChanges` counts; those seeds and expectations must mirror production, and `line-tracker.test.ts` cases that expected the first prompt not to change mode need updating.
- Rules out: `default_mode` as a pre-detection hint for Cisco, Junos or F5. If a "likely starting mode" is wanted later, it needs a distinct field that does not claim confirmation.
- Recorded: `default_mode` stays required in the schema (the Rust `PlatformIndex` field is a non-optional `String`). On a platform with prompt patterns it is not a hint: the mode stays unconfirmed until a prompt matches. The spec update for #284 documents this.
