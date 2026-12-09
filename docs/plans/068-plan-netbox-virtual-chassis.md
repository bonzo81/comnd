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
| `use_virtual_chassis_name` | Name hosts by virtual chassis | on | Turns the chassis model on. Off = today's per-device listing with device names. |
| `use_master_primary_ip` | Use only the master's IP | off | When a chassis has more than one member with a primary IP, show one host at the master's address instead of a folder of members. |
| `show_devices_without_primary_ip` | Show devices with no primary IP | off | Caches devices with no primary IP so they can be listed. Applies to every device, chassis or not. Turning it on needs a refresh; turning it off prunes the entries immediately. |

All three are read at merge time, so the tree reacts without a sync — except
enabling `show_devices_without_primary_ip`, because the data is not in the
cache until the next sync. The UI says so (inline note plus a toast).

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
and `get_host_groups`, so a host and its folder can never disagree.

With `use_virtual_chassis_name` on, members are grouped by chassis id and
ordered by `vc_position`, then device id:

1. Candidate rows are the members with a primary IP. With
   `use_master_primary_ip` and more than one candidate, only the master (or the
   first candidate when the master has no address) survives.
2. `show_devices_without_primary_ip` adds the address-less members.
3. No rows → the chassis is not in the tree at all.
4. One row → **one host named by the chassis**, at that member's address. Its
   host id stays `netbox:<member id>`, so the per-device overlay, enable flag,
   last-connected time and the device tab keep working.
5. Two or more rows → a **chassis folder** named by the chassis
   (`__netbox__:vc:<chassis_id>`), placed under the anchor member's
   site/location group; the members keep their device names inside it.

A chassis with no name (failed or absent lookup) is not treated as a chassis:
its members stay ordinary hosts with their device names.

Devices outside a chassis, and members of an unnamed chassis, are listed when
they have an address, or when `show_devices_without_primary_ip` is on. An
address-less row is non-connectable: the tooltip shows `Hostname/IP —`, and the
connect path refuses with a toast before any IPC.

`use_virtual_chassis_name` off disables steps 1–5 entirely; the
show-without-IP setting still applies, because it is source-wide.

## Tests

- `netbox/client.rs`: optional address parsing, chassis name/count/master/
  `vc_position`, the detail fallback and its failure, the `chassis` and
  `chassis-lookup-error` mock scenarios.
- `netbox/mod.rs`: one-row chassis, folder, master-only, master-without-IP
  fallback, show-without-IP, setting off, unnamed chassis, disabled member.
- `netbox/inventory.rs`: the sync gate, the cache flag, pruning.
- `hosts.rs`: handler-level merge for folder / master-only / off.
- `settings-screen.test.ts`: toggle persistence, refresh hint, list pruning.
- `host-tooltip.test.ts`: member count and the em dash for no address.

## Mock scenarios (debug builds)

`test_netbox_set_scenario` with:

- `chassis` — four members of `stack-core`: 401 master with `127.0.0.1`, 402
  with `127.0.0.2` and an id-only reference (detail lookup), 403/404 with no
  primary IP. Default settings give a folder of two; master-only gives one
  host; with show-without-IP on (after a refresh) four rows appear.
- `chassis-lookup-error` — the same devices with a failing detail endpoint, so
  402 keeps its device name and stays in the sync.
