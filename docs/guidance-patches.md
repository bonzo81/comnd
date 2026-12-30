# Guidance patches

Dated record of rules added to `AGENTS.md` after an agent session showed the
file was missing something it should have covered. Each entry names the lines
added and the failure that motivated them.

## 2026-10-30

Source: issue #61, strengthening the smoke suite's mutation check.

### Verification Requirements

Added:

> On Windows, `npm run smoke` rewrites line endings in `src-tauri/Cargo.toml`
> and `src-tauri/gen/schemas/*.json` (LF to CRLF) with no content change, so
> `git status` lists them as modified while `git diff` shows nothing. Before
> committing, run `git diff -- <file>` on each listed file: revert it with
> `git checkout -- <file>` only when that prints nothing, and keep it when it
> shows real edits.

Why: every smoke run left those three files listed as modified with an empty
diff, which made the working tree look dirty before each commit and risked
committing line-ending churn.

### Commit Messages

Added:

> A body line that begins `word: ` (for example `code: …` or `app: …`) is
> parsed as a footer token and triggers the `footer-leading-blank` warning.
> Reword it so it does not start with a token and colon.

Why: a commit body line beginning `app: ` tripped the rule twice, and the
warning names a blank-line problem rather than the real cause, so the fix took
several attempts.

## 2026-10-30 (issue #67)

Source: issue #67, allowing concurrent sessions to the same host.

### Verification Requirements

Added:

> The driver is not bundled: on Windows the suite needs `msedgedriver.exe` on
> `PATH`, at the version matching the installed WebView2 runtime (download
> `msedgedriver.microsoft.com/<version>/edgedriver_win64.zip`); a missing or
> mismatched driver fails every scenario with `can not find binary
> msedgedriver.exe in the PATH`. Inside scenarios, poll with
> `browser.execute(() => !!document.querySelector(".sel"))` — a `waitUntil`
> predicate built on `(await browser.$(".sel")).isExisting()` never turns false,
> so it times out on a dialog that has already closed.

Why: the smoke suite could not run at all on Windows until the matching driver
was downloaded, and the new duplicate-session scenario then hung on its
`dialog is gone` wait because an `isExisting()` predicate cannot observe a
closed dialog — it reports the last successful lookup forever.

## 2026-11-02 (issue #89)

Source: issue #89, keyboard and accessibility assertions in the smoke suite.

### Verification Requirements

Changed:

> Add `npm run smoke:mutation` when you change `test/smoke/` or the mock host,
> and `npm run smoke -- --mutation=focus|name|layout` when you touch the focus,
> accessible-name or layout assertions. Every mutation run must produce exactly
> one named expected failure and exit 0 when it appears; a clean pass means the
> assertion no longer catches the class of bug it exists to catch. The bare
> `--mutation` (`npm run smoke:mutation`) breaks the SSH send path, so its
> failure must also report the app's non-zero `ssh_send` drop count. The three
> category runs instead must report their own assertion's failure message plus
> `mutation activation: <category> applied`, and carry no `ssh_send` count. CI
> runs `npm run smoke` and all four mutation runs on every PR.

Why: the file described one mutation run, so an agent touching the focus or
layout assertions had no reason to run the category that covers them, and the
`ssh_send` drop-count requirement read as applying to every mutation run.

Added:

> CI resolves Node from `lts/*` (four jobs in `ci.yml`); there is no `engines`
> field and no `.nvmrc`, so a new LTS can break `npm run test` on every OS with
> no code change. Node 26 defines `localStorage` and `sessionStorage` on
> `globalThis` but leaves them `undefined` unless the process starts with
> `--localstorage-file`, and Vitest's jsdom environment does not overwrite
> globals that already exist — `tests/harness.ts` therefore installs an
> in-memory `Storage` for both. Reproduce a CI-only frontend failure locally
> with `npm exec --yes --package=node@<version> -- node
> node_modules/vitest/vitest.mjs run`.

Why: `lts/*` moved to Node 26.13.0 and 43 tests across 7 files failed on all
three OSes with no code change. The cause took a reproduction under the exact
Node version to find, because the local Node 24 run passed.

## 2026-11-03 (PR #96)

Source: PR #96, the visual baseline and manual matrix for issue #57.

### Git Hygiene → When addressing review comments

Added:

> Bot reviewers can put findings in the review body instead of an inline
> thread. `reviewThreads` then reports every thread resolved while those
> findings are still open, so read the bodies as well: `gh api
> repos/bonzo81/comnd/pulls/<n>/reviews`, then each review's `body`.

> A body finding has no thread. Answer it with one top-level PR comment
> (`gh pr comment <n> --body-file <file>`). Reply inside a thread only for
> that thread's finding, and resolve the thread only once the fix is pushed.

Why: a CodeRabbit review left three findings in the review body with no inline
thread. The thread listing reported all nine threads resolved, so a
thread-based check said the review was fully addressed while three findings
were still open — they were only caught by reading the review bodies
separately, and the reply for them had to be a top-level comment because there
was no thread to answer.

## 2026-11-05 (PR #97)

Source: PR #97, smoke coverage for the auth URL CTA.

### Verification Requirements

Added:

> `cfg(test)` and `cfg(debug_assertions)` are independent: `cargo test --release`
> compiles tests with `debug_assertions` off, so a test that touches a
> debug-only helper fails to compile with `E0425 cannot find ...` even though
> `cargo test` passes. Gate the helper and its test
> `#[cfg(any(debug_assertions, test))]`, as `pub mod test_server` does at
> `src-tauri/src/lib.rs:10`, and run `cargo test --release --lib --no-run` when
> you add a test around debug-only code — CI runs only the debug profile, so
> nothing else catches it.

Why: a test was written against a `#[cfg(debug_assertions)]` counter and
compiled only under `#[cfg(test)]`, so `cargo test --release` failed with nine
`E0425` errors while `cargo test` stayed green. The same mismatch was found a
second time in `src/secrets/mod.rs` (issue #103). The `test_server` module
already used the correct gate, but the file never said so.

## 2026-11-05 (issue #101)

Source: issue #101, making release PRs run CI.

### Release Flow → Release PR checks

Added:

> `actions/create-github-app-token@v3` takes `client-id`; `app-id` still exists
> but is deprecated. actionlint 1.7.12 ships a stale bundled manifest and
> reports `client-id` as undefined and `app-id` as required — a false positive,
> disproved by run 42109716249. No workflow linter runs in this repo, so do not
> switch to the deprecated input to silence one.

Why: a bot review ran actionlint against the new token step and reported both
"missing input app-id" and "input client-id is not defined". Both are wrong —
the pinned v3 action marks `app-id` deprecated in favour of `client-id`, and the
step had already run green. The only way to satisfy the linter was to adopt the
deprecated input, so following the finding would have made the workflow worse
while looking like a fix. Nothing in AGENTS.md said a reviewer's linter could be
wrong about a pinned action, or that this repo has no workflow linter of its own.

## 2026-11-16 (PR #156)

Source: weekly session audit; the session that added the issue and PR templates.

### Verification Requirements

Added:

> `.github/pull_request_template.md` carries a hand-copied checklist of the
> gates above, and nothing syncs it. When you add, rename or re-condition a
> gate here (including a new `--mutation=` category), edit the template in the
> same PR.

Why: the template copies the gate list from this file, and the copy has already
drifted: it lists four `--mutation=` categories while this file lists six. The
session that wrote it flagged the duplication, but nothing in AGENTS.md told a
later agent to keep the two in step.

## 2026-12-07 (weekly session audit)

Source: weekly session audit. Two independent sessions hit the same Windows
noise: the Rust fixture module work (#183, PR #217) after a plain `cargo check`,
and the terminal scrollback preference (#194) after `npm run smoke`.

### Verification Requirements

Changed:

> On Windows, `npm run smoke` rewrites line endings in `src-tauri/Cargo.toml`
> and `src-tauri/gen/schemas/*.json`, and a plain `cargo check` in
> `src-tauri/` rewrites the same four schema files the same way (LF to CRLF)
> with no content change, so `git status` lists them as modified while
> `git diff` shows nothing.

Why: the bullet named only `npm run smoke`, so the fixture-module session saw
four dirty schema files after `cargo check` alone and had to work out from the
empty diff that they were the known noise rather than something its own change
had produced. The handling advice was already right; only the list of commands
that trigger it was too narrow. It now names both, and the four files are
counted so an agent can tell this apart from a real schema regeneration.

## 2026-12-15 (weekly session audit)

Source: weekly session audit. Two sessions hit the same close-path failure from opposite
ends: the undock PR (#222, 2026-11-25) added the close confirmation and found the missing
grant, and the 0.7.0 release then shipped with every close path dead (2026-11-26), because
the undo feature it built on registered `onCloseRequested` without ever granting
`core:window:allow-destroy`. The grant rule is already in the list from #350; this records
the cancelled-close cleanup detail and the external-link rule.

### What NOT To Do

Changed:

> Windows using `onCloseRequested`/`destroy()` require `core:window:allow-destroy` —
> never remove it while the close path exists; `npm run lint:window-capabilities` guards
> this. Cleanup that must not run on a cancelled close belongs on `Destroyed`, not
> `CloseRequested`.

Why: with `onCloseRequested` registered, Tauri prevents the native close and leaves the
actual close to JavaScript. The rejected `destroy()` call is swallowed inside the event
handler, so every normal way of closing the window did nothing and there was no error to
follow. The second half is the same discovery from the other side: once a close can be
cancelled, `CloseRequested` fires before the confirmation resolves, so the panel cleanup
that ran on it tore the undocked window down while the app stayed open.

Added:

> No `<a href target="_blank">` for external navigation — the WebView does not open it, so
> the link renders and does nothing (issue #229). External URLs go through `openUrl()`
> (`open_url_cmd`), as terminal links do. Failure handling is not uniform:
> `wireReferenceLink` shows a toast, while the `src/main.ts` open-url action and
> `src/components/terminal-view.ts` currently swallow the rejection.

Why: the KB viewer's "Documentation" link was an `<a href target="_blank">`, and the same
rule had to be restated in two prompts two days apart (#229, 2026-11-26, and #232,
2026-11-27) because nothing in the repo said the WebView ignores it. The link was visible,
focusable and inert: no navigation, no error, no toast. `wireReferenceLink` is the only
call site that reports an open failure; the main-window and terminal-link handlers
currently drop the rejection, so the rule does not claim a toast repo-wide.

## 2026-12-21 (weekly session audit)

Source: weekly session audit. The 2026-12-07 run dropped the Dependabot
rebase fact for want of a second occurrence: its only sighting was the
2026-11-22 triage. The 2026-11-29 triage of eight failing Dependabot PRs
(#241–#248) hit it again and also showed how parallel Cargo bumps can
conflict, so this is its recurrence.

### Dependency updates

Added:

> Dependabot does not rebase a PR that is merely behind `main`: the default
> `rebase-strategy: auto` fires only on a merge conflict. A PR that would pass on
> current `main` can therefore keep failing CI until it is rebased. Comment
> `@dependabot rebase`, then re-check — a rebase fixes a stale branch, never a
> real failure such as a peer-dependency mismatch or a genuine test break.

> Merge Cargo bumps one at a time. Each one rewrites `src-tauri/Cargo.lock`,
> so parallel bumps can conflict; merge one, then rebase or regenerate the
> lockfile for the next.

> Alert disposition is ADR 009: dismiss only when the vulnerable code cannot
> reach a release artifact and either no patched version exists or the only
> path to one is out of scope; otherwise leave the alert open.

Why: all eight PRs in the 2026-11-29 batch were based on a `main` two commits
old, and sorting their CI failures took a full triage pass. Commenting
`@dependabot rebase` confirmed the split: three went green, three still failed
on current `main` (two on the same smoke assertion, one in the mutation sweep),
and the two that failed `npm ci` on a peer mismatch stayed red. The repo said
nothing about either the rebase trigger or the lockfile ordering.

## 2026-12-30 (weekly session audit)

Source: weekly session audit. The smoke trigger named the keystroke path, the
suggestion controller, the terminal view and `test/smoke/`, but not markup that
a smoke scenario inspects. Two merged PRs failed the `smoke` job on assertions
about the controls smoke drives, and a review of the CI history for #266–#276
found the same gap.

### Smoke tests

Added to the `Smoke tests` bullet in `AGENTS.md`:

> or dialog, menu or form markup whose smoke scenario asserts tab stops, focus
> or the active control state.

Why: PR #267 added a legacy-SSH fieldset to the NetBox Configure dialog, which
put a new Tab stop in the dialog; its smoke scenario still expected the old
control list, so CI failed until the assertion was updated in-PR. PR #275's new
status-bar session menu check left the wrong tab active, so a later
`duplicate-session` assertion timed out on CI until a follow-up commit restored
the tab. Reviewing #266–#276 found three smoke failures, all real test bugs in
the PR itself and all caught only by the `smoke` job. The existing trigger
named the keystroke path, the suggestion controller, the terminal view and
`test/smoke/`, but not markup that a smoke scenario inspects, so agents were
told to skip `npm run smoke` on exactly the changes that broke it.
