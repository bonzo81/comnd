# 033. A smoke scenario's action is performed inside the poll, so a lost set or click is a flake and a dead control still fails

Date: 2026-12-15

Status: Proposed

## Context

The smoke suite drives the real debug app through WebDriver, and several unrelated PRs have
lost CI time to the same family of failure: a scenario acts **once**, then polls for the result,
and a single lost interaction is reported as a product regression.

Three recorded occurrences:

- **`themes-and-text-scale`** (PR #222, 2026-11-25). The scenario set the Reading Comfort UI
  scale slider once, then polled the computed `--text-scale` for 30 seconds. The captured state
  showed the slider still at its 1.15 preset, so the scenario failed with
  `Reading Comfort: the UI text scale never reached 1.5x` on a commit that touched no Reading
  Comfort code, after passing on that PR's first commit and on `main`. Probing the app path
  directly — 25 rapid set-then-`input` iterations in the built app — applied the scale every
  time, so the wiring was sound and the single write was what went missing.
- **`enableSuggestions`** (PR #238, 2026-11-27). The helper clicked the suggestions toggle and
  read `aria-checked`; an absent attribute was treated as "off", and under `--jobs=3` a click
  could be lost entirely, so the helper reported a state the app never had. The helper now
  seeds the persisted preference keys and dispatches the preference events directly instead of
  clicking the controls menu, which is rebuilt on every open and can lose a click under
  parallel workers.
- **The #229/#230 PR (2026-11-27).** The `smoke` job failed three times: once on
  `themes-and-text-scale`, then twice on `enableSuggestions`, each a 31-second input timeout in
  code the PR did not touch. The identical commit passed on the fourth run.

A fourth failure is the same shape but a Windows-local artefact: `keyboard-focus` failed with
`document focused false` during a local `--jobs=3` run, because three app windows on one desktop
display contend for keyboard focus. CI is not affected — it gives each Linux scenario its own
Xvfb display for exactly this reason (`AGENTS.md`).

The suite has no recorded policy for telling a flake from a regression, so each occurrence was
argued from first principles and the cheapest available lever — a longer timeout — was always
within reach. `docs/testing/visual-baseline.md` already handles the deterministic-noise half of
this problem for screenshots; this ADR covers interaction timing.

## Options considered

- **Raise the timeout.** Cost: the failure being fixed is a write that never happened, not an
  app that was slow; the scenario still fails at any timeout, and every genuine hang now costs
  more wall time.
- **Skip or mark the scenario flaky in CI.** Cost: retires the assertion class permanently, which
  is the failure mode the mutation gate exists to prevent.
- **Re-run the whole scenario on failure.** Cost: hides a real regression behind a green retry,
  and doubles the job's wall time whenever anything fails.
- **Perform the action inside the poll, and let the read gate the pass.** The scenario sets the
  control on every attempt (`actOn`'s pattern, already the repo's answer to a detached node) and
  waits for the observable result; a control that genuinely does nothing still never reaches the
  expected read.
- **Retry the action a bounded number of times, never the assertion.** Cost: a narrower version
  of the above, and only correct where the action is idempotent and the read is unambiguous — a
  toggle is, a drag is not; it still loses the write if every attempt lands on a node the
  rebuild has already replaced.

## Decision

A scenario's action is performed **inside** its poll, and the read is what passes. A rebuild
landing between the action and the read can then no longer lose it, while a control that does
nothing still fails. `actOn` re-queries and acts inside one polled `execute`, and the Reading
Comfort text-scale scenario sets the slider on every `waitUntil` attempt. Where an idempotent
action depends on transient UI, the helper may repeat it on each poll or retry reopening the
surface (`openControlsMenu` retries the open up to four times), but the assertion itself is
never retried. Where a click can be lost altogether, seed the persisted state and dispatch the
app's own event instead, as `enableSuggestions` does.

Two supporting rules:

- **An absent attribute is unknown, not false.** A helper that reads `aria-checked` (or any other
  state attribute) waits for the attribute to exist before interpreting it.
- **A flake is proven, not assumed.** The identical commit is re-run. Different scenarios failing
  on each run, in code the change does not touch, is a suite flake; the same assertion failing
  repeatedly is a regression and gets diagnosed. `--jobs=3` focus contention on a single Windows
  desktop is a local artefact, not a regression, and CI's per-scenario Xvfb display is where the
  scenario is proven.

Timeouts stay as safety nets, not as the fix. No scenario is skipped, quarantined or loosened to
make a run green.

## Consequences

- What gets easier: a smoke failure now has a first question with a recorded answer — did the
  action land? — and `themes-and-text-scale` and `enableSuggestions` are the worked precedent
  for the next one.
- What gets harder: an action with a side effect that is not idempotent (a drag, a double-click, a
  scroll) cannot simply be moved inside the poll; it needs a read that proves the interaction
  happened, and that is more work than adding a retry.
- What this rules out: raising a timeout to absorb a lost write, and a CI retry that turns a real
  regression green.
- Unrecorded: the root cause of a lost click under parallel workers. The suite now tolerates it;
  nothing has established why WebKitWebDriver drops the interaction, so the retries and direct
  state seeding are mitigations rather than a fix.
