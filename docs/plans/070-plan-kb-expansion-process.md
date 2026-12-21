# 070. KB expansion process

Repeatable process for adding commands to the bundled KB. Accuracy comes first.
Rules are in `docs/specs/06-knowledge-base.md` (Provenance) and ADR-035.
An agent-executable, tool-agnostic version of these steps is `.agents/skills/kb-expansion/SKILL.md`.

## Batch scope

- One platform, one category, about 20-40 commands per PR.
- Pin the target software version per platform before starting.
- Pick commands from the vendor's command reference index, not from memory.

## Sources

- Only hosts in the platform's `source_domains` (`index.yaml`).
- Use the reference for the right product line (for example Catalyst 9300 and
  ISR/ASR pages differ). Say so in `notes` when a command may vary.
- Fetch pages with `web_fetch`. `curl` is blocked by Cisco.

## Steps

1. List candidate commands from the command reference index.
2. Draft YAML from the fetched page text. Never write syntax from memory.
3. Independent second pass: a separate reviewer (person or agent) re-reads the
   source and checks name, syntax, tokens, mode, `introduced` and examples.
4. Lab verification: run each command on a lab device (Cisco CML or DevNet
   sandbox, vJunos, F5 BIG-IP VE, Linux container). Record
   `verified_on.method: device` and the `device` value. Documentation-only
   entries use `method: documentation`.
5. Run `cargo test`, `cargo clippy --all-targets -- -D warnings`,
   `cargo fmt --all -- --check`, and `npm run lint:legacy-ratchet`.
6. Open a small PR using the checklist below.

## Reviewer checklist

- [ ] Every command has `provenance` with a source URL from the allow-list.
- [ ] Syntax matches the cited page for the pinned version.
- [ ] `mode`, `introduced`, `negatable` and tokens are correct.
- [ ] Multi-word choice values are avoided or the command has no tokens.
- [ ] Lab-verified entries name the device and version.
- [ ] No name was added to `legacy-unverified.txt` (`npm run lint:legacy-ratchet` enforces this against the base revision).
- [ ] Any edited legacy command was back-filled with provenance and removed from the list.

## Backfill

Shrink `legacy-unverified.txt` per platform: re-verify an entry against its
source, add `provenance`, and remove the name from the list in the same PR.

## Re-verification

On each new vendor release, re-check commands whose `verified_on.version` is
older than the pinned version, and update the date.

## Pilot findings (cisco-iosxe, interfaces)

- 2 commands added from the Catalyst 9300 IOS XE 17.17 reference
  (`errdisable recovery cause`, `errdisable detect cause`).
- Choice tokens do not support multi-word values, so `errdisable detect cause`
  has no tokens.
- Lab verification is pending for both; they are `method: documentation`.
