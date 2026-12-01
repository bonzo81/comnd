# 026. Legacy SSH algorithms are a per-host opt-in, appended after the modern lists

Date: 2026-12-01
Status: Proposed

## Context

Issue #255 reports that Comnd cannot reach older network kit at all. The client
starts from russh's safe defaults, which exclude SHA-1 key exchange, SHA-1 MACs
and CBC ciphers. A device that answers with only
`diffie-hellman-group-exchange-sha1` and `diffie-hellman-group14-sha1` fails
before authentication with "No common Kex algorithm", and the same devices
usually fail the next negotiation too, because they also require `hmac-sha1`
and a CBC cipher.

`SshSession::connect` (`src-tauri/src/ssh.rs`) builds `client::Config` from
`Default::default()` and sets only the keepalive fields, so the offered lists are
exactly `russh::negotiation::Preferred::DEFAULT`. `client::Config.preferred` is a
public field of type `Preferred` (kex, key, host-key certificates, cipher, mac,
compression), so the lists can be extended without patching russh.

russh 0.65 exposes the relevant names as constants: `kex::DH_GEX_SHA1`,
`kex::DH_G14_SHA1`, `kex::DH_G1_SHA1`, `mac::HMAC_SHA1`, `mac::HMAC_SHA1_ETM`,
`cipher::TRIPLE_DES_CBC` and `cipher::AES_128_CBC`/`AES_192_CBC`/`AES_256_CBC`.
It has no `hmac-sha1-96`, so a device that requires only that MAC stays
unreachable after this decision. Nothing in russh hard-rejects the SHA-1 names:
they are registered in the kex map and are offered whenever a `Preferred` list
names them. `cipher::TRIPLE_DES_CBC` is gated behind russh's `des` feature, which
the crate's dependency declaration enables; the `des` crate was already in the
lock file, so this adds no new package.

Scoping on 2026-12-01 settled two things the issue left open. First, one switch
for all three lists is too coarse: a device that only needs a CBC cipher should
not also be offered group1. Second, the setting must cover NetBox-sourced
devices, which are read-only and saved through `DeviceOverlay`
(`src-tauri/src/netbox/mod.rs`), not through the host form. The issue text still
proposes a single switch and has not been updated.

ADR 008 already accepts one legacy concession for the same target devices
(ssh-rsa host keys, kept through the `rsa` feature). ADR 019 records the project's
pattern for a security-weakening option: default off, warned about at the point
of use, and bounded to the thing it exists for.

## Options

- **Always append the legacy names, with no setting.** Cost: every host offers
  legacy algorithms even where it has no use for them, and a peer that offers
  no modern match can negotiate a weaker algorithm without an explicit per-host
  choice.
- **One global setting.** Cost: legacy devices are usually a small subset of the
  host list, so one switch weakens every host at once.
- **One per-host switch covering all three lists (the issue's proposal).**
  Cost: cannot narrow the weakening to the family the device actually needs;
  unchecking requires a new build or a second setting.
- **One checkbox per algorithm name.** Cost: eight controls on the host form,
  a much larger combination matrix to test, and UI the target user has to read
  like a man page.
- **Replace the modern lists when the setting is on.** Cost: a device that
  supports modern algorithms can be pushed onto legacy ones, which is the
  downgrade the opt-in exists to prevent.
- **Per-host opt-in with a master switch and four sub-toggles: KEX, group1**
  **separately, MAC, Cipher; legacy names appended after the modern lists.**
  Cost: four stored flags per host, four controls in each form, and a larger
  list-composition test matrix — accepted for the narrowing it buys.

## Decision

Legacy SSH support is opt-in per host and off by default, stored as four
booleans (key exchange, group1, MAC, cipher). One master switch on the host form
checks or clears them; unchecking them individually narrows the set. The same
four flags ride on `DeviceOverlay`, so NetBox-sourced devices opt in through the
Configure dialog.

When a family is enabled, its names are appended after `Preferred::DEFAULT` in
that family's order and never replace or reorder a modern name. A capable device
therefore still negotiates a modern algorithm; legacy is offered only when
nothing else matches. All four off reproduces today's offered lists exactly.

The covered names are: KEX `diffie-hellman-group-exchange-sha1` and
`diffie-hellman-group14-sha1`; group1 `diffie-hellman-group1-sha1` on its own;
MAC `hmac-sha1` and `hmac-sha1-etm`; cipher `3des-cbc` and
`aes128-cbc`/`aes192-cbc`/`aes256-cbc`. A failed negotiation keeps russh's text,
which already names the family and both sides, and adds one sentence pointing
at the setting only when the host's opt-in is off.

## Consequences

- Easier: devices that offer only SHA-1 KEX, SHA-1 MACs or CBC ciphers become
  reachable per host, without changing the default for anyone else. A device
  that supports modern algorithms keeps them.
- Harder: two forms (host and NetBox Configure) must stay in step, `duplicateHost`
  must copy the flags, and the composition of each offered list needs a test
  per toggle so a future edit cannot reorder or drop a modern name.
- Harder: some legacy kit cannot be reached even with this. russh 0.65 has no
  `hmac-sha1-96`, and host-key algorithms are not part of this decision; a
  device that insists on either still fails. That is unrecorded progress, not a
  silent gap.
- Accepted risk: a peer that offers only legacy algorithms, or that is malicious
  or compromised, can negotiate one on any host where the user opted in. An
  active attacker cannot strip a capable peer's modern names without breaking
  the signed exchange hash, so this is not a silent downgrade of a capable
  device. The blast radius is bounded by the opt-in being explicit, per host,
  and by the form's warning text. `diffie-hellman-group1-sha1` is 1024-bit and
  materially weaker, which is why it has its own toggle rather than riding with
  the other KEX names.
- Rules out: enabling legacy algorithms by default, offering them before the
  modern lists, and any global "legacy for every host" switch. Any of those
  supersedes this ADR.
- Revisit when russh drops or adds these names, when the target kit is upgraded
  and the opt-in has no users, or if `hmac-sha1-96` support becomes available.
- Guarded by: a test that all-off equals `Preferred::DEFAULT`; a test per
  toggle for the appended names; an integration test against a mock SSH server
  that offers only legacy algorithms, proving the connection fails with the
  flags off and succeeds with them on.
