# Knowledge base scale benchmark

This benchmark measures the packaged Linux app for [#319](https://github.com/bonzo81/comnd/issues/319). It does not set a CI timing gate or change how the app loads commands.

## Run it

Use an x86-64 Debian-based Linux desktop or WSL 2 with Python 3.10 or newer, `dpkg-deb`, and the app's runtime libraries. Install `WebKitWebDriver` for WebKitGTK 4.1 (`webkitgtk-webdriver` on Ubuntu 26.04; `webkit2gtk-driver` on earlier releases), plus `xvfb`, `xauth`, `dbus`, `python3-yaml`, and `python3-paramiko`. Download the Linux `.deb` to measure; do not install it. Use fresh paths for `--log` and `--output` or the runner will overwrite those files.

From the repository root:

```sh
xvfb-run -a dbus-run-session -- env \
  WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 \
  NO_AT_BRIDGE=1 python3 scripts/benchmark-kb.py \
  /path/to/Comnd_0.10.0_amd64.deb --log /tmp/comnd-kb-driver.log \
  --output /tmp/comnd-kb-baseline.jsonl
```

The runner unpacks a fresh copy for each case and uses temporary app data and WebKit profiles. The five SSH tabs connect only to a local test server, which acts like a Junos prompt and echoes input without executing commands. No installed app, personal commands, or real SSH hosts are used.

The runner defaults to three runs per case. Use `--runs 1 --case stock` to check the setup. Output is one JSON object per line: package and runtime metadata, then raw measurements. For the scaled cases, synthetic commands add unique names to copies of the bundled entries while retaining their platform, category, and shared prefixes.

## What it measures

Each run starts a fresh app process. It opens the default Cisco IOS-XE browse screen, switches to Junos, filters it, moves down one result, searches across all platforms, then opens five Junos terminal tabs. Timing starts at the input or navigation action and ends at the next paint opportunity after the expected UI appears. It includes the app's existing typing delays, but not the time for the WebDriver request to reach the app.

| Measurement | Start and end |
|---|---|
| Cold browse | First switch to Junos to all its rows rendered. The runner checks that Comnd has not loaded Junos already; the operating system's file cache is not cleared. |
| Warm browse | Type `sh` to filtered rows; then move down to the next selected row. |
| Global search | Switch to command search and type `sh` to the first painted state; then measure a repeat query. IOS-XE and Junos are already loaded by browse; other platforms are not. An empty first result is recorded as such, not treated as a successful search. |
| Terminal suggestions | After the tab has loaded its command set, type `s` to visible suggestions. Record the first and fifth tabs. SSH setup is outside the measurement. |
| Memory | Proportional set size (PSS), which apportions shared pages, for the app and its WebKit child processes. Sample after search with zero, one, and five terminal tabs. Exclude the driver, display server, and SSH fixture. |

## Baseline: Comnd 0.10.0

Package: [`Comnd_0.10.0_amd64.deb`](https://github.com/bonzo81/comnd/releases/tag/v0.10.0), commit `e2e82707e361457f470324b1254999db5c1ae1ff`, SHA-256 `85df6943b5b83f8b524832bfd4d740d54a68fefeb450651584b2f19bc9a7522a`.

Machine: Ryzen 7 5700X, 16 logical CPUs, about 31 GiB available to WSL 2. The run used Ubuntu 26.04.1 LTS (kernel `6.18.58.1-microsoft-standard-WSL2`), WebKitGTK and WebKitWebDriver `2.52.6-0ubuntu0.26.04.2`, and Python 3.14.4. It ran under Xvfb with the rendering overrides in the command above. These are headless Linux results, not measurements of native Windows or macOS builds.

Each column shows the median of three fresh app runs. The 10,000-Junos case leaves the other platforms at stock size.

| Measurement | Stock | 5,000 per platform | 10,000 on Junos |
|---|---:|---:|---:|
| Commands, total / Junos | 239 / 87 | 25,000 / 5,000 | 10,152 / 10,000 |
| Cold Junos browse (ms) | 42 | 522 | 1,105 |
| Warm browse filter (ms) | 13 | 239 | 461 |
| Warm browse, one arrow step (ms) | 30 | 654 | 626 |
| First global search showing matches (ms) | 135 | Not measured; false empty in 3/3 runs | 991 |
| Warm global search (ms) | 140 | 2,392 | 1,389 |
| Warm global search matches | 82 | 7,738 | 4,983 |
| Terminal suggestions, tab 1 / tab 5 (ms) | 61 / 57 | 83 / 62 | 82 / 63 |
| PSS, 0 / 1 / 5 tabs (MiB, rounded) | 239 / 251 / 267 | 733 / 706 / 821 | 584 / 613 / 862 |

At 25,000 commands, the first search painted `No results` after a median of 131 ms. All three runs returned 7,738 matches after a retry; 131 ms is not a successful search time. Cold browse includes catalog loading, transfer to the UI, and rendering, so it does not isolate YAML parsing time. PSS is a snapshot of the whole app; allocator and garbage collection timing can move it down as well as up. The difference between two snapshots is not a direct measure of retained command data.

## What to improve first

1. **Global search.** A query can see an empty catalog while an earlier load is still running. Keep loading distinct from no matches, then limit the command data fetched and the results rendered. On this setup, aim for real results within **500 ms on first search** and **250 ms on repeat** at both larger sizes. The current 120 ms typing delay is included.
2. **KB browse.** A single arrow step rebuilds the list, including a linear index lookup for each row. Update selection without rebuilding the list, then limit how many rows render at once. Aim for **50 ms per arrow step**, **100 ms to filter**, and **300 ms to open Junos** at both larger sizes. When limiting rows, update the benchmark waits to check usable results and navigation rather than require every match in the DOM.
3. **Terminal tabs.** Each tab fetches its own full catalog. At 10,000 Junos commands, median app memory rose from 613 MiB at one tab to 862 MiB at five. Measure what each tab retains before deciding what to share. Keep broad-prefix suggestions under **100 ms** once the catalog is loaded at both larger sizes; all measured trials already met this target.

These are provisional median targets for follow-up work on the same setup, not release criteria or CI gates. The results support improving how commands reach and render in the UI first. They do not justify replacing YAML or changing the keystroke suggestion path.
