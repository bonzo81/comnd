# 035. Bundled KB commands require authoritative provenance

Date: 2026-12-20
Status: Accepted

## Context

Users trust the knowledge base only if every command in it is correct. The
bundled KB grows by hand, and a wrong command is worse than a missing one.
Nothing recorded where an entry came from or whether anyone checked it.

## Decision

- Every bundled command carries a `provenance` block: one or more `sources`
  (https URLs on the platform's `source_domains` allow-list in `index.yaml`)
  and `verified_on` (`method`: `documentation` or `device`, a software
  `version`, a `YYYY-MM-DD` date; `device` is required when the method is
  `device`).
- Commands that existed before this rule are listed in
  `knowledge-base/<platform>/legacy-unverified.txt`. This list may only shrink.
  A listed command must not have provenance; a name that no longer exists
  fails as stale.
- The check is a Rust test in `src-tauri/src/kb/validate.rs`, run by
  `cargo test`. It compares names in the working tree, not a base revision, so
  it cannot detect a name added to the legacy list or an edit to a legacy
  command. `scripts/check-legacy-ratchet.mjs` (`npm run lint:legacy-ratchet`,
  run by the `frontend` job) closes the first gap by comparing each list with
  the base revision and failing on any added entry. When the base revision has
  no list for a platform, any entry must name a command that existed in that
  platform at the base, so the PR that introduces the list cannot also add a
  new unsourced command to it. Reviewers enforce back-fill on edit.
  `provenance` and `source_domains` are not Rust struct fields,
  so the runtime schema and the contract fixture stay unchanged.
- Drafts come from fetched authoritative pages, never from model memory. A
  second, independent pass checks each field against the source.

## Consequences

- New commands cost more effort, and the cost is the point.
- The legacy list gives a measurable backfill target.
- Lab verification is recorded but not enforced by CI.
