---
name: kb-expansion
description: Add or back-fill commands in the Comnd bundled knowledge base with authoritative provenance and verification
disable-model-invocation: false
---
# SKILL: KB expansion

Add commands to `knowledge-base/<platform>/commands/<category>.yaml` so every entry is
accurate and traceable. A missing command is acceptable; a wrong command is not.

This runbook names capabilities, not tools. Use whatever your environment offers for each:
"fetch a web page as text", "read and edit files", "run a shell command". If a capability
is missing, stop and report it rather than substituting memory.

Read first: `docs/specs/06-knowledge-base.md` (schema and Provenance), `docs/adr/035-kb-commands-require-authoritative-provenance.md`, `docs/plans/070-plan-kb-expansion-process.md`.

## Inputs (ask the requester if any is missing)

- Platform: `cisco-iosxe`, `cisco-nxos`, `f5-tmos`, `juniper-junos` or `linux-bash`.
- Target software version, such as `17.17` or a Junos release.
- Category (one per batch).
- Batch size: 20-40 commands. Do not exceed it.

## Hard rules

1. Never write syntax, modes, versions or examples from memory. Every field comes from a
   page you fetched in this session.
2. A source URL must be https on a host in that platform's `source_domains`
   (`knowledge-base/<platform>/index.yaml`).
3. If a page does not state a field, omit the field or drop the command. Do not guess.
4. Use the reference for the right product line. If a command differs between lines
   (for example Catalyst vs ISR/ASR), say so in `versions.notes` or drop it.
5. Record `verified_on.method: documentation` unless a human ran the command on a device.
   Never claim `device` yourself.
6. Do not add names to `legacy-unverified.txt`. To back-fill a legacy command, add
   provenance and remove its name from that file in the same change.
7. Tokens: choice values are single words. If a command has multi-word choices, omit
   `tokens` and keep the syntax string.
8. Never invent a source, quote, or URL.
9. Versions: one entry covers every release in its range. Never duplicate a command per
   release. Set `introduced` to the earliest release the docs state, and `deprecated` only
   if the docs say it was removed. If the docs give no introduction version, omit it. The
   engine filters on the major version only, so `16.5.1a` behaves as `16`. Keep the exact
   value as documentation, and use `versions.notes` for behaviour that differs between
   releases. If syntax differs between releases, add a note or drop the command, because
   the same name and mode cannot appear twice. Do not add minor-version filtering without
   a trusted release history (post-MVP).

## Steps

1. **Pin scope.** Confirm the four inputs. Read the platform's `index.yaml` and list the
   existing command names (including `legacy-unverified.txt`). For a new batch, skip
   names that already exist. For a backfill request, the targets are existing legacy
   entries: select them by name and add provenance instead of skipping them.
2. **Select commands.** Fetch the vendor's command reference index for the pinned version.
   Choose commands for the category, preferring ones network engineers use daily. Pass
   condition: a list with a source page URL for each.
3. **Fetch each page as text.** Fetch the page and read the syntax, mode, defaults and
   usage notes from it. If a fetch fails or is blocked, try a different authoritative page
   on an allowed host; if none works, drop the command and record it as skipped.
4. **Draft YAML** following the schema in the spec: `name`, `syntax`, `description`,
   `category`, `mode`, `examples`, `versions`, `tags`, plus `provenance` (`sources[].url`,
   `sources[].doc_version`, `verified_on.method/version/date`). Date is today's date,
   `YYYY-MM-DD`.
5. **Second pass (independent).** A different agent or session, with no access to your
   draft reasoning, re-fetches each cited page and checks name, syntax, tokens, mode,
   `introduced`, examples and negation against the page. It reports each mismatch. Fix or
   drop every mismatch. Pass condition: zero unresolved mismatches.
6. **Run the gates** in `src-tauri/`: `cargo test --lib kb::`, then `cargo test`,
   `cargo clippy --all-targets -- -D warnings`, `cargo fmt --all -- --check`. From the repo
   root, after `git add`: `npm run lint:eol` and `npm run lint:legacy-ratchet`.
7. **Commit and open a PR** using Conventional Commits (`feat(kb): ...`, body lines at most
   100 characters). Follow the repo PR template.

## Stop conditions

Stop and report, do not guess, when: the platform or version is unclear; a source host is
not on the allow-list; two authoritative pages disagree; a page is unreachable and no
alternative exists; or the second pass finds a mismatch you cannot resolve from the page.

## Handoff (put in the PR body)

- Commands added, with the source page for each.
- Commands skipped and why.
- A list of every command still needing device verification. A human runs these on a lab
  device (CML, DevNet sandbox, vJunos, F5 BIG-IP VE, a Linux container), then changes
  `verified_on` to `method: device` with a `device` value, and updates `version` and
  `date` to the software version tested and the date of that test.
- Reminder for reviewers: CI rejects new names in `legacy-unverified.txt` and checks names,
  not content, so confirm that edited legacy commands were back-filled with provenance.
