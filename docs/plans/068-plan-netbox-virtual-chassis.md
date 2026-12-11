# Plan: NetBox virtual chassis in the host tree

Status: implemented (#326). Supersedes the naming-only behaviour shipped in the
first revision of that PR. Audience: implementers who need the shape of the
feature without re-reading the code.

## Problem

NetBox models a stack (Cisco StackWise, Juniper VC, …) as one virtual chassis
made of device records. Each member has its own name — `switch-DC-1 (1)`,
`switch-DC-1 (2)`, … — and usually only one of them (the NetBox *master*)
carries a management address. Listing every device under its own name turns one
switch into several unrelated hosts in the tree.

## Settings (Settings → NetBox → Devices)

| Key | Label | Default | Effect |
|---|---|---|---|
| `use_master_primary_ip` | Show only the master member | off | Lists just the chassis host and hides the other members **that have a primary IP**. Members with no primary IP stay listed while `show_devices_without_primary_ip` is on. |
| `show_devices_without_primary_ip` | Show devices with no primary IP | off | Caches devices with no primary IP so they can be listed. Applies to every device, chassis or not. Turning it on needs a refresh; turning it off prunes the entries immediately. |

The chassis model itself has no switch: a virtual chassis is always one host
named by the chassis, with its members nested beneath it. Both settings are
read at merge time, so the tree reacts without a sync — except enabling
`show_devices_without_primary_ip`, because the data is not in the cache until
the next sync. The UI says so (inline note plus a toast).

## Sync

`fetch_devices` returns every device the API lists, including those with no
primary IP (`RawNetBoxDevice.address: Option<String>`). `build_entries` decides
what to cache:

- a device with no address is counted in `SyncReport.no_primary_ip` and cached
  only when `show_devices_without_primary_ip` is on;
- every cached device carries the **chassis roster** — the names of all
  members, in `vc_position` order, taken from the full device list before any
  row is filtered. The tooltip can name members the cache does not hold (no
  primary IP, disabled, or skipped by the platform policy);
- the cache records `includes_without_primary_ip`, so the settings UI can tell
  "the last sync included them" from "refresh needed" instead of guessing;
- `NetBoxInventory::retain_with_primary_ip` prunes those rows when the setting
  is turned off, without a sync. Each pruned row's enable flag and overlay move
  to `cache.pruned` and come back with the device on a later sync. The prune is
  written to disk before the in-memory cache is published, and a flag-only
  change is still saved;
- a sync whose snapshot allowed addressless rows re-reads the saved setting
  before returning and prunes again when it has been turned off in the
  meantime.

Chassis data comes from the nested `virtual_chassis` object on the device list
(name, member count, master id) plus the device's `vc_position`. When a
deployment returns only the chassis id, the chassis detail fills the missing
name, member count and master; lookups run four at a time under a 15-second
whole-enrichment deadline, so a stalled detail endpoint cannot hold the cache
hostage. Rows from lookups that finished keep their metadata, and any failure
is logged: the device keeps its own name.

## Tree

`layout()` in `netbox/mod.rs` is the single decision point for both `get_hosts`
and `get_host_groups`, so a host and its chassis parent can never disagree.

Members are grouped by chassis id and ordered by `vc_position`, then device id:

1. Candidate rows are the members with a primary IP. With
   `use_master_primary_ip`, only the master (or the first candidate when the
   master has no address) survives.
2. `show_devices_without_primary_ip` adds the address-less members.
3. No rows → the chassis is not in the tree at all.
4. One row → **one host named by the chassis**, at that member's address. Its
   host id stays `netbox:<member id>`, so the per-device overlay, enable flag,
   last-connected time and the device tab keep working.
5. Two or more rows → a **chassis row** named by the chassis
   (`netbox:vc:<chassis_id>`) with no address of its own, and every member
   (the master included) as a child host under its own device name and
   address. The chassis row carries the member-count badge; it expands and
   collapses on a click and on ArrowRight/ArrowLeft, and its expansion state
   persists per host id. It is not connectable and is hidden from the host
   lists and global search, which stay connect targets.

A chassis with no name (failed or absent lookup) is not treated as a chassis:
the device whose own chassis name is missing stays an ordinary host even when
its siblings form a chassis, so a failed lookup can never hide it.

Devices outside a chassis, and members of an unnamed chassis, are listed when
they have an address, or when `show_devices_without_primary_ip` is on. An
address-less row is non-connectable: its connection dot is hollow (ring
3.75:1), the tooltip shows `Hostname/IP —`, and both the connect path and
`resolve_connect_params` refuse with a toast/error before any IPC or credential
lookup.

## Tests

- `netbox/client.rs`: optional address parsing, chassis name/count/master/
  `vc_position`, the detail fallback and its failure, the `chassis` and
  `chassis-lookup-error` mock scenarios.
- `netbox/mod.rs`: chassis host, nested members, master-only, master-without-IP
  fallback, show-without-IP, unnamed chassis, disabled member, member roster,
  connect params without an address.
- `netbox/inventory.rs`: the sync gate, the cache flag, pruning, pruned
  preferences, the roster.
- `hosts.rs`: handler-level merge for the chassis host and its children.
- `nav-panel-virtual-chassis.test.ts`: badge, single-click expansion, collapse,
  search reveal, incremental expansion without duplicates.
- `settings-screen.test.ts`: toggle persistence, refresh hint, list pruning,
  queued-save snapshot, failure recovery.
- `host-tooltip.test.ts`: member count and the em dash for no address.

## Mock scenarios (debug builds)

`test_netbox_set_scenario` with:

- `chassis` — four members of `stack-core`: 401 master with `127.0.0.1`, 402
  with `127.0.0.2` and an id-only reference (detail lookup), 403/404 with no
  primary IP. Default settings give one `stack-core` host with a `4` badge and
  `stack-core-2` beneath it; master-only hides the member; with show-without-IP
  on (after a refresh) all four members are listed.
- `chassis-lookup-error` — the same devices with a failing detail endpoint, so
  402 keeps its device name and stays in the sync.
