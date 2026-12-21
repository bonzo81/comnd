# Knowledge Base

## Design Principles

* Human-readable and human-editable (YAML)
* Version-aware — commands carry version applicability metadata
* Platform-scoped — one file per platform
* Shipped with the app, updatable independently of app releases
* Community-extensible in future

## Design Decision: Self-Contained Platform Files

Each platform is fully self-contained. Command descriptions are duplicated across platforms as needed — this is a knowledge base, not a codebase. Duplication is intentional:

* No cross-references to resolve at runtime
* Each platform file is independently editable
* Easy for contributors to add new platforms without understanding shared structure
* Platform-specific wording can diverge without affecting others

## File Structure

```
knowledge-base/
  linux-bash/
    index.yaml          # platform metadata
    commands/
      networking.yaml
      filesystem.yaml
      process.yaml
      ...
  cisco-iosxe/
    index.yaml
    commands/
      show.yaml
      interface.yaml
      routing.yaml
      bgp.yaml
      ...
  cisco-nxos/
    index.yaml
    commands/
      ...
  juniper-junos/
    index.yaml
    commands/
      operational.yaml
      interfaces.yaml
      ...
  f5-tmos/
    index.yaml
    commands/
      ...
```

## Platform Index Schema (`index.yaml`)

```yaml
id: cisco-iosxe
name: Cisco IOS-XE
description: Cisco IOS-XE for routers and enterprise switches
reference_url: "https://www.cisco.com/c/en/us/support/ios-nx-os-software/ios-xe-17/series.html"
versions:
  - "15.x"
  - "16.x"
  - "17.x"
prompt_patterns:
  user-exec: '^[\w\-]+>'
  privileged-exec: '^[\w\-]+#'
  global-config: '^[\w\-]+\(config\)#'
  interface-config: '^[\w\-]+\(config-if\)#'
  routing-config: '^[\w\-]+\(config-router\)#'
  line-config: '^[\w\-]+\(config-line\)#'
default_mode: privileged-exec
negation_prefix: "no "             # optional; see Negation below
```

`prompt_patterns` are matched against the **entire trailing line** of output (the detector wraps each pattern in `^(?:…)$`). A pattern must describe the prompt alone, with nothing after it — if it also matched prompt + typed characters (e.g. `Router#sh`), prompt detection would re-fire while the user types, resetting the shadow buffer and wiping the ghost-text suggestion.

`default_mode` is required in the schema, but it is read only when a platform defines no `prompt_patterns`. A platform that defines prompt patterns starts with no confirmed mode and shows unfiltered suggestions until its first prompt matches (ADR-028); its `default_mode` is never applied as a pre-detection hint. `linux-bash` ships `prompt_patterns: {}` and `default_mode: shell`, so it starts in `shell`, its only mode.

`secret_prompt_patterns` is an optional list of regex strings matched against the **entire trailing line** as output arrives, before the normal prompt idle window. This prevents early secret keystrokes from entering the shadow buffer. A match clears and suppresses the shadow buffer and suggestions until the next normal prompt. Use narrowly scoped patterns for secret-entry prompts only. When a user index is merged with a bundled platform, omitting this field inherits the bundled patterns; an explicit empty list overrides them.

```yaml
secret_prompt_patterns:
  - '^\[sudo\] [Pp]assword for [^:]+:\s*$'
  - '^[Pp]assword:\s*$'
```

The `reference_url` is shown in the command detail as a **Documentation ↗** link — one link per platform pointing to the official command reference. It opens in the default browser through the app's external-link command (`open_url_cmd`), in the KB screen and in both side-panel homes; a platform with an empty `reference_url` shows no link.

## Command Schema

All description/helper text lives inline in the command entry. This is what populates the sidebar when a user selects a suggestion. Use YAML block scalars (`|`) for multiline text.

`syntax` is the **human-readable display string**. It is derived from `tokens` when `tokens` is present and is the only syntax field a reader needs to look at. `tokens` is the **machine-readable** form used by the suggestion engine and (in future) per-argument help, validation, and device-enumerable tab-completion. Both are kept in sync by the author; the `syntax` string is not parsed at runtime.

When `tokens` is absent (legacy entries), the engine falls back to the current `name.startsWith(input)` behaviour against `name`/`aliases` and `syntax` is display-only.

```yaml
commands:
  - name: show ip interface brief
    syntax: "show ip interface [brief | <interface-name>]"
    tokens:                         # see Token Schema below
      - lit: show ip interface
      - choice: [brief]
        optional: true
      - var: interface-name
        type: enumerable
        source: device
        optional: true
    description: |
      Displays IP address, status, and protocol state for interfaces.

      Use 'brief' for a compact summary of all interfaces.
      Omit 'brief' and specify an interface name for full detail.
    category: networking
    mode: privileged-exec          # see Canonical Mode Values below
    order: fixed                    # see Order Rules below (optional, default fixed)
    negatable: false                # see Negation below (optional, default false)
    aliases:                         # alternative ways to type this command
      - sh ip int br                 # aliases are prefix-matched like the command name
      - show ip int brief
    examples:
      - command: show ip interface brief
        description: Summary of all interfaces
      - command: show ip interface GigabitEthernet0/0/0
        description: Full detail for a specific interface
    versions:
      introduced: "12.0"
      deprecated: null
      notes: null
    tags:
      - interfaces
      - networking
      - troubleshooting
```

### Provenance

Every bundled command carries a `provenance` block recording where its syntax came from and how it was checked. The app does not read it at runtime (serde ignores the key); it exists so a reviewer can verify any entry in seconds and CI can refuse an unsourced one. See ADR-035 and `docs/plans/070-plan-kb-expansion-process.md`.

```yaml
    provenance:
      sources:
        - url: "https://www.cisco.com/c/en/us/td/docs/switches/lan/catalyst9300/software/release/17-17/command_reference/b_1717_9300_cr/interface_and_hardware_commands.html"
          doc_version: "Cisco IOS XE 17.17.x (Catalyst 9300)"
      verified_on:
        method: documentation      # documentation | device
        version: "17.17.x"         # software version the check applies to
        date: 2026-12-20           # YYYY-MM-DD
        device: "Catalyst 9300"    # required when method is device
```

* `sources` — at least one entry. `url` must be `https` with a host in the platform's `source_domains` (see below). `doc_version` names the documentation release the page describes.
* `verified_on.method: documentation` means syntax was checked against the cited page only. `device` means the command was also run on the named device or lab image, and `device` is then required.
* A command without `provenance` must be listed in `<platform>/legacy-unverified.txt` (one command name per line). The list is a ratchet: it may only shrink. A listed command that gains `provenance` must be removed from the list, a listed name that no longer exists fails `cargo test`, and adding a name fails `npm run lint:legacy-ratchet`, which compares the list with the base revision.

The platform `index.yaml` carries `source_domains`, the allow-list of hosts a source URL may use (for example `cisco.com`; a subdomain such as `www.cisco.com` matches). It is read only by the CI check.

### Disabled commands

Ignoring a command in the KB viewer is a non-destructive disable. Its name is
recorded in `<platform>/_disabled.yaml` in the user KB (format unchanged):

```yaml
disabled:
  - show ip route
```

The loader keeps the command in the merged store with `disabled: true`. The flag
is computed at load, never authored, and is stripped from YAML writes. Two IPC
projections then diverge:

* `query_kb` — active commands only. Ghost text and the dropdown never see a
  disabled command. `validate_kb` validates this same active set.
* `get_all_kb_commands` — active and disabled commands. The browse list keeps a
  disabled entry in its original category and position, struck through and
  dimmed; it stays selectable and searchable, and its detail panel shows a
  "disabled from suggestions" banner plus an Ignore/Enable toggle.

Deleting is different: `_deleted.yaml` removes the command from both
projections, because a tombstone is not a disable. If a name is in both lists,
the delete wins.

## Token Schema

`tokens` is an ordered list. Each entry is one of four token kinds. Every entry may carry `optional: true` (default `false`). Required tokens are matched positionally in `fixed` and `flags-anywhere` order modes; `flags-anywhere` lets optional tokens float (see Order Rules).

### Token kinds

**`lit` — literal keyword(s).** Fixed text the user must type. May be multi-word (e.g. `show ip interface`); whitespace within is significant. The matcher treats a multi-word `lit` as a single positional token; the engine matches it token-by-token against the input buffer. `lit` is the only token kind that contributes to prefix matching for the command itself.

```yaml
- lit: show ip interface
```

**`choice` — enumerated choice.** One of a fixed set of keywords. Modelled as a YAML list of strings. Used for flags that take a known keyword set (`permit | deny`, `in | out`, `brief | detail`). A `choice` of one element is valid (a single optional keyword). May carry `descriptions` — a map of option → meaning, shown in the dropdown choice rows and the sidebar token breakdown. Display-only; the matcher ignores it.

A `choice` may carry `repeatable: true` to match any number of times. An **optional** `choice` under `flags-anywhere` floats anywhere in the token list — including before a required positional — and stays on offer while its flags can still be typed; a required `choice` keeps its declaration order. A typed word that matches the optional choice is that flag, never the value of a required free `var` (so `sed -n -i` is two flags, not a `-n` flag plus a script named `-i`).

Under `flags-anywhere`, a completed single-dash word may combine several one-character flags. `-ni` is read as `-n` + `-i` when every character after the dash names a declared one-character `choice` on that command; each flag consumes one repeatable-`choice` match and the cluster is never taken as the value of a free `var`. A word that mixes a declared flag with an undeclared character (`sed -nz`) is rejected as a whole rather than partially applied or used as a value. A word whose characters name no declared flags (`head -20`) stays whole. `--long` forms and a bare `-` are never clusters.

```yaml
- choice: [permit, deny]
- choice: [in, out]
  optional: true
- choice: ["-l", "-a", "-h"]
  optional: true
  repeatable: true
  descriptions:
    "-l": Long listing
    "-a": Include hidden files
    "-h": Human-readable sizes
```

**`var` — variable slot.** A free-form or device-enumerable placeholder. Carries `type` and `source`, and an optional `description` (display-only help text for the slot, e.g. "Interface, prefix, or route to show"):

```yaml
- var: interface-name
  type: enumerable      # enumerable | free | numeric | choice
  source: device        # device | kb | none     (only meaningful when type: enumerable)
  optional: true
```

| `type` | Meaning | Example variables |
|---|---|---|
| `enumerable` | A bounded set the device (or KB) can list | interface names, VLAN IDs, ACL names, route-map names |
| `free` | Unbounded free-form text | description text, route-map name being created, hostname |
| `numeric` | Numeric value, optionally bounded via `min`/`max` | OSPF process-id, BGP AS number, ping repeat count, VLAN ID when typed as a number |
| `choice` | Choice drawn from a dynamic list (e.g. known interface types) — rare; prefer `choice` token for static sets | — |

| `source` | Meaning |
|---|---|
| `device` | The live device knows the set (e.g. `show interfaces` lists interface names). Future hook for device tab-completion. MVP: ghost text shows the placeholder only. |
| `kb` | The KB carries a static example list via `values:` on the token (e.g. common interface type prefixes). |
| `none` | Not enumerable. Treated as `free` for matching purposes. |

A `var` may carry `values: [...]` for `source: kb` static lists, and `min`/`max` for `type: numeric`:

```yaml
- var: as-number
  type: numeric
  min: 1
  max: 4294967295
- var: interface-type
  type: enumerable
  source: kb
  values: [GigabitEthernet, TenGigE, Loopback, Vlan, Tunnel]
```

**`pipe` — pipe / filter separator.** First-class modelling of `|` (Cisco `| section`, `| include`, `| begin`, bash `|`). Followed by a `lit` or `var` naming the filter subcommand and a `var` for the filter argument. A command may declare `pipe` once at the end of its `tokens` to opt into pipe suggestions; absence means the command does not accept a pipe.

```yaml
- pipe: true                  # marks that a pipe is accepted here
  filters:                    # one entry per supported filter subcommand
    - lit: section
      var: regex
      type: free
    - lit: include
      var: regex
      type: free
    - lit: begin
      var: regex
      type: free
  optional: true
  repeatable: true            # pipes may chain (| include x | section y)
```

For bash pipelines (`cmd | grep ... | awk ...`), the same `pipe` token kind is used; the command's own `pipe.filters` list is empty or omitted (the post-pipe command is arbitrary), and the engine falls back to platform-level pipe-completion behaviour defined in `index.yaml` (post-MVP). MVP scope: model the token so the schema is not blocked; engine need not act on `pipe` beyond recognising it.

### Order Rules

The `order` field on the command controls how tokens are matched against the input buffer:

| `order` | Meaning | Typical platforms |
|---|---|---|
| `fixed` (default) | Tokens appear in the declared order. Optional tokens may be omitted but not reordered relative to required tokens. | Cisco IOS-XE, NX-OS, Arista EOS, F5 tmsh |
| `flags-anywhere` | Required positional tokens (`lit`, required `var`, required `choice`) keep their order. Optional tokens (`choice`, `lit`, `var`, `pipe`) may appear anywhere in the token list, not only after the last required token; an optional `choice` marked `repeatable: true` may be matched any number of times and stays on offer while its flags can still be typed. When a typed word matches a repeatable `choice`, it is that flag, never the value of a required free `var`. A clustered short flag (`-ni`, `-la`) is split into its declared one-character flags and consumes one `choice` match per flag; a cluster containing an undeclared flag is rejected as a whole. | Linux bash (getopt-style), some NX-OS show filters |
| `free` | All tokens after the command stem may appear in any order. Rare; used for commands whose arguments are pure key/value filters (e.g. `show mac address-table` filters). | Cisco `show ...` filter chains |

If `order` is omitted it defaults to `fixed`.

### Negation

`negatable: true` declares that the platform's negation prefix may be applied to this command. The prefix itself is platform-defined in `index.yaml` (see Platform Index Schema below). MVP: the engine treats `no <name>` (Cisco) / `--no-<flag>` (linux) as a match on the same KB entry; a single `negatable` flag avoids duplicating `no shutdown`, `no ip route ...` etc. as separate commands.

```yaml
# cisco-iosxe/index.yaml
negation_prefix: "no "
```

```yaml
# the command
- name: shutdown
  negatable: true
  tokens:
    - lit: shutdown
  ...
```

Negation is opt-in per command. Not every command can be negated (e.g. `show` commands cannot).

### Prefix Commands

Some platforms have commands that can precede other commands: linux `sudo <cmd>`, F5 bash `tmsh <cmd>`. These are declared in `index.yaml`:

```yaml
# linux-bash
prefix_commands:
  sudo:
    unlocks: [shell]           # modes whose commands match after the prefix
    skip_flag_value: ["-u"]   # flag+value pairs skipped before the inner command

# f5-tmos
prefix_commands:
  tmsh:
    unlocks: [tmsh]
```

The engine detects `<prefix><space>` at input start, strips the prefix (and `skip_flag_value` pairs like `sudo -u root`), then matches the remainder against commands in the `unlocks` modes — regardless of the current prompt mode (so `tmsh list ltm virtual` works from bash). If the inner text matches nothing, matching falls back to normal behaviour so the prefix command's own KB entry (e.g. `sudo` with its `-u` flag, `tmsh` doc entry) still suggests. The prefix command should also have its own command entry (for its flags/description); inner commands are plain entries in their native mode — `tmsh list ltm virtual` is stored as `list ltm virtual` with `mode: tmsh`.

### Sub-mode context

The existing `mode` field already gates which commands appear in which prompt context. No new field is needed: a command like `ip address` carries `mode: interface-config`, and the prompt detector's mode state already filters it. The relationship to a parent command (e.g. `interface` enters `interface-config` where `ip address` applies) is implicit in the mode chain and does not need to be modelled in tokens. This is deliberate — the prompt is the source of truth for current mode, not the command history.

## Canonical Mode Values

Each platform defines its own mode values. Commands use these in the `mode` field.

**Cisco IOS-XE / NX-OS:** `user-exec`, `privileged-exec`, `global-config`, `interface-config`, `routing-config`, `line-config`

**Juniper Junos OS:** `operational`, `configuration`, `shell`. Junos declares no `negation_prefix`: a configuration change that removes a statement is authored as its own `delete ...` entry alongside the `set ...` entry, so no engine support is needed.

**F5 TMOS:** `tmsh-root`, `ltm`, `net`, `sys`, `bash`

**Linux bash:** `shell` (single mode — no sub-modes in MVP)

## Alias & Prefix Matching

Both the command `name` and all `aliases` are prefix-matched against the user's input buffer. For example, typing `sh ip` would match:

* `show ip interface brief` (via alias `sh ip int br`)
* `show ip route` (via name prefix)
* `show ip bgp summary` (via name prefix)

Matching is case-insensitive. Results ranked by: exact prefix match on name first, then alias matches, then by category relevance.

## KB File Organisation

Command YAML files within each platform are grouped by **command category** (not by command root). Categories map to functional areas a network engineer thinks in:

* `networking.yaml` — interfaces, IP, ARP, MAC tables
* `routing.yaml` — static routes, OSPF, BGP, EIGRP
* `switching.yaml` — VLANs, STP, port-channels
* `system.yaml` — hostname, NTP, logging, users
* `security.yaml` — ACLs, AAA, crypto
* `monitoring.yaml` — show commands for status, counters, logging

Each platform uses whatever categories make sense for it. Not all platforms need the same files.

## Version Filtering Logic

* If host has no OS version set in saved host settings → show all commands for that platform
* If host has OS version set → show commands where `introduced <= host_version` and `deprecated` is null or `deprecated > host_version`
* Commands with version caveats shown with a ⚠️ indicator

**Version comparison (MVP): major version matching.** The user enters a version string (e.g. `"17.6"`, `"16.12.4a"`) in the saved host settings. For comparison purposes, only the **major version** is used (first numeric segment): `"17.6"` → major `17`, `"16.12.4a"` → major `16`. Command `introduced: "16.0"` → major `16`.

A command is shown if its `introduced` major version ≤ host major version, and its `deprecated` major version (if set) > host major version.

This avoids the rabbit hole of cross-platform version string semantics (Cisco, F5, and Linux all use different formats). Granular sub-version filtering is a post-MVP enhancement if needed.
