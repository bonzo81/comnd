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
| `use_master_primary_ip` | Show only the master member | off | Lists just the chassis host and hides the other members. Off shows them beneath the chassis host, each connectable by its own address. |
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
- the cache records `includes_without_primary_ip`, so the settings UI can tell
  "the last sync included them" from "refresh needed" instead of guessing;
- `NetBoxInventory::retain_with_primary_ip` prunes those entries when the
  setting is turned off, without a sync.

Chassis data comes from the nested `virtual_chassis` object on the device list
(name, member count, master id) plus the device's `vc_position`. When a
deployment returns only the chassis id, one `GET /api/dcim/virtual-chassis/<id>/`
per distinct chassis fills the missing fields; any failure is logged and the
device keeps its own name.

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
its members stay ordinary hosts with their device names.

Devices outside a chassis, and members of an unnamed chassis, are listed when
they have an address, or when `show_devices_without_primary_ip` is on. An
address-less row is non-connectable: the tooltip shows `Hostname/IP —`, and the
connect path refuses with a toast before any IPC.

## Tests

- `netbox/client.rs`: optional address parsing, chassis name/count/master/
  `vc_position`, the detail fallback and its failure, the `chassis` and
  `chassis-lookup-error` mock scenarios.
- `netbox/mod.rs`: chassis host, nested members, master-only, master-without-IP
  fallback, show-without-IP, unnamed chassis, disabled member, member names.
- `netbox/inventory.rs`: the sync gate, the cache flag, pruning.
- `hosts.rs`: handler-level merge for the chassis host and its children.
- `nav-panel-virtual-chassis.test.ts`: badge, single-click expansion, collapse.
- `settings-screen.test.ts`: toggle persistence, refresh hint, list pruning.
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
