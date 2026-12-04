# 030. `flags-anywhere` floats repeatable flags anywhere in the token list

Date: 2026-12-04

Status: Proposed

## Context

`flags-anywhere` exists for getopt-style commands, but the engine and the spec
disagree about what that means. `matchUnordered`
(`src/lib/suggestion-engine.ts`) finds the last required token and treats
everything before it as a fixed prefix; the spec's Order Rules table said the
same — `choice` and optional `var` tokens may float only **after the last
required token** (`docs/specs/06-knowledge-base.md` § Order Rules).

Commands like `sed -n -i -E 's/a/b/' file` put flags before a required
positional, so their flag `choice` lands inside the fixed prefix. The
sequential walk consumed exactly one flag and never revisited it;
`resolveCurrent` then pointed at the required `script` var, and the
optional-unit pass that re-offers a `repeatable` choice was never reached.
`ls -l -a` worked only because its path var is optional.

The same split put every optional token before the last required token into
the required walk, which had no optional-skip branch. That is why
`curl -O -L url` also failed: the optional `-o`/`-X`/`-d`/`-H` pairs blocked
the second flag.

The bundled KB declares 15 such entries (linux `cp`, `mv`, `rm`, `mkdir`,
`touch`, `gzip`, `grep`, `sed`, `xargs`, `ping`, `curl`, `wget`, `ssh`, `scp`,
and F5 `grep`), so either the entries are modelled outside what the schema
documents, or the rule is too narrow. Issue #290 records the failure.

Related and separate: clustered short flags (`sed -ni`, `ls -la`) are not
decomposed at all — `completedWordMatchesToken` compares a completed word whole
against each choice, so `sed -ni ` matches nothing (or, after this change, is
taken as a required var value) and `-la` is absorbed as a free var value. The
spec does not address clustering.

## Options considered

- **Remodel the 15 KB entries so flags sit after the required var.** Rejected:
  it contradicts the commands' real syntax, and it does not stop a user typing
  the getopt form.
- **Leave the engine, keep the spec as written.** Rejected: the documented rule
  is what hides the remaining flags, and it cannot express a flag set that
  applies anywhere in the argument list.
- **Treat `flags-anywhere` as fully free-order matching.** Rejected: required
  positional tokens must keep their relative order, or `cp src dst` and
  `cp dst src` become indistinguishable.
- **Also decompose clustered short flags (`-ni` → `-n` `-i`) in this change.**
  Deferred: a different matching problem, not needed to fix #290, and it keeps
  the change reviewable. Recorded in `docs/specs/08-future-open-questions.md`.
- **Widen `flags-anywhere`: an optional repeatable `choice` floats anywhere in
  the token list, including before the last required token.** Chosen. It fixes
  all 15 entries at once without editing the KB.

## Decision

Under `flags-anywhere`, required positionals (`lit`, required `var`, required
`choice`) keep their declaration order, while every optional token (`choice`,
`lit`, `var`, `pipe`) floats across the whole list. An **optional** `choice`
marked `repeatable: true` is matchable at any point and may be consumed any
number of times; a required `choice` keeps its position. A floating flag
cannot match before the command stem (`sed -n` matches, `-n sed` does not), and
a completed bare `-` is left to the positional matcher rather than read as a
prefix of every flag. This widens only where a floating token may appear;
`fixed` and `free` matching are unchanged, and the `free` path keeps its
historical matcher.

When a typed word could be either a flag or the value of a required free `var`,
the flag wins: `sed -n -i ` is two flags with `script` still the next required
slot, never one flag plus a script named `-i`.

While an empty current word can still be a flag, the optional repeatable choice
stays the current token, so `sed -n ` and `sed -n -i ` keep offering
`-i`/`-E`. A
typed word that prefixes no option falls through to the next required
positional, so `sed -n -i s/a/b/` points at `script`.

The Order Rules table in `docs/specs/06-knowledge-base.md` is rewritten to
state the new rule; the code must not be left contradicting the spec.
Clustered short flags remain unsupported and are recorded in
`docs/specs/08-future-open-questions.md`.

## Consequences

- Easier: all 15 affected bundled entries accept multi-flag use
  (`cp -r -i src dst`, `grep -i -n foo file`, `curl -O -L url`) with no KB
  edits. The flag precedence rule removes a whole class of "flag swallowed as a
  value" misreads.
- Harder: the required-prefix split stops being a simple index boundary — the
  walk must re-offer floating choices while still advancing required
  positionals in order. A command that genuinely takes a value beginning with
  `-` for a required free var can no longer express it through
  `flags-anywhere`.
- Rules out: modelling getopt-style commands by reordering their tokens, and
  full free-order matching for `flags-anywhere`.
- Not addressed: clustered short flags (`sed -ni`, `ls -la`) still fail. A
  future change would decompose a completed word against the choice set before
  falling back to var matching.
- Documentation: spec 06 § Token kinds and § Order Rules rewritten; spec 08
  gains the clustering gap.
- Tests: `suggestion-engine.test.ts` covers the two-flag-before-required-var
  case, a repeated flag, and representative `cp`/`grep`/`curl` shapes, while
  the existing flags-anywhere, repeatable-choice, fixed and free cases keep
  passing.
