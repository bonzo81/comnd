# Plan: Add a bundled Junos OS knowledge base with full platform parity

Status: draft; not implemented.

## Goal

Add `knowledge-base/juniper-junos/` as a fifth bundled platform: ~60–80 commands
across 6–8 category files covering operational (`show`, `clear`, `request`, `ping`,
`traceroute`), configuration (`set` and explicit `delete`) and shell (`%`) modes.
Wire it through the app like IOS-XE/NX-OS: badge, host form, highlighting, NetBox
mapping, docs and tests.

## Not doing

- No schema or engine change — `delete` is authored as explicit entries, not new
  negation logic.
- No new Junos SSH mock or smoke scenario; prompt/mode proof comes from a replay
  fixture plus a manual KB-screen check.
- No import/LLM changes and no NetBox write paths.
- Not re-authoring other platforms; Junos duplication is intentional.

## Rules

- Platform id `juniper-junos`; directory `knowledge-base/juniper-junos/`;
  `reference_url` points at Juniper's Junos OS documentation.
- Modes: `operational`, `configuration`, `shell`; `default_mode: operational`;
  no `negation_prefix`.
- Prompt patterns (whole trailing line, per `docs/specs/06-knowledge-base.md`):
  - `operational: '^[\w.\-]+@[\w.\-]+>$'`
  - `configuration: '^[\w.\-]+@[\w.\-]+#$'`
  - `shell: '^[\w.\-]+@[\w.\-]+(?::[^%]*)?%$'` (covers `user@host%` and
    `user@host:~ %`)
- `secret_prompt_patterns: ['^[Pp]assword:\s*$']`.
- `versions: 23.x, 24.x, 25.x, 26.x`; most commands `introduced: "12.1"` or older.
- Entries follow spec 06 exactly: `syntax`, `tokens`, `description`, `category`,
  `mode`, `aliases`, `examples`, `versions`, `tags`. `set` entries start with a
  `lit: set`; `delete` entries start with `lit: delete`.
- Pipe support uses the `pipe` token with Junos filters (`match`, `except`,
  `count`, `display set`, `no-more`).
- Badge `JUNOS`, label `Juniper Junos OS`; add `--color-badge-junos` in every
  theme block, `--color-platform-tint-junos`, and `.badge-junos` CSS.
- Add the platform to every hard-coded list: `PLATFORM_META`,
  `PLATFORM_COLOR_CLASS`, `highlight-rules.ts`, host-form platform and
  highlight-profile selects, settings NetBox override list.
- NetBox: map slugs `juniper-junos`, `junos`, `juniper` to `juniper-junos`;
  update the tests and smoke expectations that currently assert Junos is skipped.
- Docs: README, `docs/specs/01`, `docs/specs/06`, `docs/specs/08`, user guide 06
  and 11, `AGENTS.md`.
- No new dependencies; match existing YAML/style conventions.

## Done looks like

- [ ] Junos KB loads with zero validation errors — proof: KB contract/validation
      test includes `juniper-junos` and `cargo test` passes.
- [ ] Prompt detection and mode switching work — proof: a `juniper-junos` fixture
      in `src/lib/stream-replay.test.ts` asserts operational → configuration →
      shell transitions; `npm run test` passes.
- [ ] Commands browse/search with the Junos badge — proof: manual KB-screen check
      notes/screenshot; `npm run build` passes.
- [ ] NetBox maps Junos devices — proof: `test_map_platform_table` asserts
      `juniper-junos` → `juniper-junos`, and the netbox smoke expectation is
      updated.
- [ ] Highlight profile applies Junos rules — proof: `highlight-rules` suite plus
      manual check.
- [ ] Docs name Junos — proof: review updated README/spec/user-guide/AGENTS.md
      lines.
- [ ] Gates exit 0: `npm run build`, `npm run test`, `npm run lint`,
      `npm run lint:eol` (after `git add`), `cargo check --all-targets`,
      `cargo fmt --all -- --check`, `cargo clippy --all-targets -- -D warnings`,
      `cargo test` — proof: pasted exit status and relevant output per command.

## Known gaps (handed over deliberately)

- Config sub-context is coarse: `[edit interfaces]` banners do not change the
  prompt, so all config commands share `configuration` mode.
- `Password:`, `New password:` and `Retype new password:` are guarded. Other
  vendor-specific prompt variants are not included unless observed.
- Exact shell command list is left to authoring (common Unix commands plus
  `cli`, `start shell`, `file ...`).
- Junos highlighter keyword sets are left to implementation, matched to
  `highlight-rules.ts` style.
- No Junos SSH mock, so no automated end-to-end suggestion test against a Junos
  device.
