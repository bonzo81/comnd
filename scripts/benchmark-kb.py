#!/usr/bin/env python3
"""Measure the published Linux .deb with synthetic bundled KB data (issue #319)."""

import argparse
import copy
import hashlib
import json
import os
import platform
import re
import signal
import socket
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from socketserver import BaseRequestHandler, ThreadingTCPServer
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import paramiko
from yaml import CSafeDumper, CSafeLoader, dump, load

PLATFORM = "juniper-junos"
CASES = (("stock", None), ("5000-each", 5000), ("10000-junos", 10000))


def prepare_catalog(kb, case, target):
    counts = {}
    for index in sorted(kb.glob("*/index.yaml")):
        folder = index.parent / "commands"
        groups = [(file, load(file.read_text(encoding="utf-8"), Loader=CSafeLoader)["commands"])
                  for file in sorted(folder.glob("*.yaml"))]
        templates = [(commands, cmd) for _, commands in groups for cmd in commands]
        if not templates:
            raise ValueError(f"{index.parent.name}: no commands to benchmark")
        size = len(templates)
        if target and (case == "5000-each" or index.parent.name == PLATFORM):
            if size > target:
                raise ValueError(f"{index.parent.name}: shipped catalog exceeds target {target}")
            for i in range(size, target):
                commands, template = templates[i % size]
                cmd = copy.deepcopy(template)
                suffix = f" benchmark-{i:05}"
                cmd["name"] += suffix
                cmd["syntax"] += suffix
                tokens = cmd.get("tokens")
                if tokens and "lit" in tokens[0]:
                    tokens[0]["lit"] += suffix
                commands.append(cmd)
            for file, commands in groups:
                file.write_text(dump({"commands": commands}, Dumper=CSafeDumper, sort_keys=False),
                                encoding="utf-8")
            size = target
        counts[index.parent.name] = size
    if PLATFORM not in counts:
        raise ValueError(f"No bundled {PLATFORM} found at {kb}")
    return counts


class Shell(paramiko.ServerInterface):
    def __init__(self, key):
        self.key = key
        self.started = threading.Event()

    def get_allowed_auths(self, username):
        return "publickey"

    def check_auth_publickey(self, username, key):
        return paramiko.AUTH_SUCCESSFUL if username == "benchmark" and key == self.key else paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED if kind == "session" else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_pty_request(self, channel, *args):
        return True

    def check_channel_shell_request(self, channel):
        self.started.set()
        return True


class LoopbackSsh(BaseRequestHandler):
    def handle(self):
        with paramiko.Transport(self.request) as transport:
            transport.add_server_key(self.server.host_key)
            shell = Shell(self.server.client_key)
            transport.start_server(server=shell)
            channel = transport.accept(10)
            if channel is None:
                raise RuntimeError("Benchmark SSH client did not open a channel")
            with channel:
                if not shell.started.wait(10):
                    raise RuntimeError("Benchmark SSH client did not request a shell")
                channel.sendall(b"\r\nbenchmark@router>")
                while data := channel.recv(4096):
                    channel.sendall(data.replace(b"\x7f", b"\b \b"))


class FixtureServer(ThreadingTCPServer):
    daemon_threads = True


def until(read, label, timeout=30):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if result := read():
            return result
        time.sleep(0.05)
    raise TimeoutError(label)


@contextmanager
def browser(binary, app_env, log):
    with socket.socket() as reserved:
        reserved.bind(("127.0.0.1", 0))
        port = reserved.getsockname()[1]
    driver = subprocess.Popen(["WebKitWebDriver", f"--port={port}"], stdout=log, stderr=log,
                              env=app_env, start_new_session=True)
    url = f"http://127.0.0.1:{port}"
    session = None

    def request(method, path, payload=None):
        data = None if payload is None else json.dumps(payload).encode()
        req = Request(url + path, data, {"Content-Type": "application/json"}, method=method)
        try:
            with urlopen(req, timeout=35) as response:
                return json.load(response)["value"]
        except HTTPError as error:
            raise RuntimeError(f"{method} {path}: {error.read().decode(errors='replace')}") from error

    def ready():
        if driver.poll() is not None:
            raise RuntimeError(f"WebKitWebDriver exited: {driver.returncode}")
        try:
            return request("GET", "/status")["ready"]
        except URLError as error:
            if isinstance(error.reason, ConnectionError):
                return False
            raise

    try:
        until(ready, "WebKitWebDriver did not start")
        result = request("POST", "/session", {"capabilities": {"alwaysMatch": {
            "webkitgtk:browserOptions": {"binary": str(binary)},
        }}})
        session = "/session/" + result["sessionId"]

        def execute(script, asynchronous=False, args=()):
            method = "async" if asynchronous else "sync"
            return request("POST", f"{session}/execute/{method}", {"script": script, "args": args})

        def key(value):
            request("POST", f"{session}/actions", {"actions": [{
                "type": "key", "id": "keyboard",
                "actions": [{"type": "keyDown", "value": value}, {"type": "keyUp", "value": value}],
            }]})

        yield execute, key, driver.pid
    finally:
        try:
            if session:
                request("DELETE", session)
        finally:
            try:
                os.killpg(driver.pid, signal.SIGTERM)
                driver.wait(timeout=5)
            except ProcessLookupError:
                driver.wait()
            except subprocess.TimeoutExpired:
                os.killpg(driver.pid, signal.SIGKILL)
                driver.wait()


def snapshot_pss(driver_pid, binary):
    def children(proc):
        for thread in (proc / "task").glob("[0-9]*"):
            try:
                pids = (thread / "children").read_text().split()
            except (FileNotFoundError, ProcessLookupError):
                continue
            yield from (Path("/proc") / pid for pid in pids)

    roots = [proc for proc in children(Path("/proc") / str(driver_pid))
             if (proc / "exe").readlink() == binary]
    if len(roots) != 1:
        raise RuntimeError(f"Expected exactly one benchmark app under the driver, got {roots}")
    pending = roots[:]
    total = 0
    while pending:
        proc = pending.pop()
        try:
            text = (proc / "smaps_rollup").read_text()
            total += int(re.search(r"^Pss:\s+(\d+)", text, re.M)[1])
            pending.extend(children(proc))
        except (FileNotFoundError, ProcessLookupError):
            continue
    return round(total / 1024, 2)


def measure(execute, action, success):
    measurement = execute(f"""
        const done = arguments[arguments.length - 1];
        const started = performance.now();
        {action}
        function sample() {{
          if ({success}) requestAnimationFrame(() => done(performance.now() - started));
          else if (performance.now() - started >= 20000) done(null);
          else requestAnimationFrame(sample);
        }}
        requestAnimationFrame(sample);
    """, True)
    if measurement is None:
        raise TimeoutError(f"UI did not reach: {success}")
    return round(measurement, 2)


def enter(selector, value):
    return f"""
        const input = document.querySelector({json.dumps(selector)});
        input.value = {json.dumps(value)};
        input.dispatchEvent(new Event('input', {{bubbles: true}}));
    """


def exercise(execute, key, driver_pid, binary, counts, app_log):
    until(lambda: execute("return !!document.querySelector('.nav-host-row')"), "App did not render hosts")
    execute("""
        const nav = document.querySelector('.nav-section-header[data-section="kb"]');
        if (nav.getAttribute('aria-expanded') === 'false') nav.click();
    """)
    count = "document.querySelectorAll('.kb-command-item').length"
    measure(execute, """
            document.querySelector('.nav-item[data-section="kb"][data-sub-id="browse"]').click();
    """, f"{count} === {counts['cisco-iosxe']}")
    if f"KB loaded platform '{PLATFORM}'" in app_log.read_text(encoding="utf-8"):
        raise RuntimeError(f"{PLATFORM} was already loaded before cold browse")
    command_count = counts[PLATFORM]
    metrics = {"cold_browse_ms": measure(execute, f"""
        const platform = document.querySelector('#kb-platform-filter-select');
        platform.value = {json.dumps(PLATFORM)};
        platform.dispatchEvent(new Event('change', {{bubbles: true}}));
    """, f"{count} === {command_count}")}
    metrics["warm_browse_filter_ms"] = measure(
        execute, enter("#kb-search", "sh"), f"{count} > 1 && {count} < {command_count}",
    )
    execute("document.querySelector('.kb-command-item[data-index=\"0\"]').click()")
    metrics["warm_browse_arrow_ms"] = measure(execute, """
        document.querySelector('.kb-command-selected').dispatchEvent(
            new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true})
        );
    """, "document.querySelector('.kb-command-selected')?.dataset.index === '1'")

    search = ".title-bar-search-input"
    rows = "document.querySelectorAll('#global-search-results [role=option]').length"
    visible = "document.querySelector('#global-search-results:not(.hidden) .title-bar-search-row')"
    metrics["first_search_ms"] = measure(execute, """
        document.querySelector('.title-bar-search-seg[aria-label="Search commands"]').click();
    """ + enter(search, "sh"), visible)
    metrics["first_search_matches"] = execute(f"return {rows}")
    if not metrics["first_search_matches"]:
        # The current app can show an empty result while its first load is
        # still in progress. Keep that observation distinct from warm timing.
        def search_ready():
            time.sleep(0.25)
            measure(execute, enter(search, "") + "input.blur();", f"!({visible})")
            measure(execute, enter(search, "sh"), visible)
            return execute(f"return {rows}")

        metrics["search_matches_after_retry"] = until(search_ready, "Command search never returned matches")

    measure(execute, enter(search, "") + "input.blur();", f"!({visible})")
    metrics["warm_search_ms"] = measure(execute, enter(search, "sh"), f"{rows} > 0 && {visible}")
    metrics["warm_search_matches"] = execute(f"return {rows}")
    measure(execute, enter(search, "") + "input.blur();", f"!({visible})")
    execute("localStorage.setItem('comnd-suggestions', '1');")

    def pss():
        time.sleep(0.5)
        return snapshot_pss(driver_pid, binary)

    connected = "document.querySelectorAll('.session-tab[data-status=\"connected\"]').length"
    metrics["pss_0_tabs_mib"] = pss()
    for i in range(1, 6):
        execute("""
            const row = document.querySelector(`.nav-host-row[data-host-id="kb-benchmark-${arguments[0]}"]`);
            row.dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
        """, args=[i])

        def attached():
            return execute(f"""
                [...document.querySelectorAll('button')]
                    .find(button => button.textContent.trim() === 'Accept and save')?.click();
                const error = document.querySelector('.tv-overlay-error:not(.hidden)');
                return error ? {{error: error.textContent}} : ({connected} === arguments[0]);
            """, args=[i])

        state = until(attached, f"SSH tab {i} did not connect")
        if isinstance(state, dict):
            raise RuntimeError(f"SSH tab {i}: {state['error']}")
        until(lambda: execute("return !!document.querySelector('.xterm-helper-textarea')"), "No terminal input")
        def terminal_ready():
            log_text = app_log.read_text(encoding="utf-8")
            return (log_text.count(f"Loaded {command_count} commands for {PLATFORM}") >= i
                    and log_text.count("Mode changed: operational") >= i)

        until(terminal_ready, f"Terminal tab {i} did not load its commands and detect the prompt")
        # Require the terminal to be ready, the full catalog to have arrived,
        # and the broad-prefix dropdown to work before sampling each tab.
        execute("""
            [...document.querySelectorAll('.xterm-helper-textarea')]
                .find(input => input.getClientRects().length)
                ?.focus();
            window.kbBenchmarkMs = null;
            document.addEventListener('keydown', () => {
                const start = performance.now();
                function sample() {
                    if ([...document.querySelectorAll('.suggestion-dropdown .suggestion-item')]
                        .some(row => row.getClientRects().length)) {
                        requestAnimationFrame(() => window.kbBenchmarkMs = performance.now() - start);
                    } else if (performance.now() - start < 10000) requestAnimationFrame(sample);
                }
                requestAnimationFrame(sample);
            }, {capture: true, once: true});
        """)
        key("s")
        elapsed = until(lambda: execute("return window.kbBenchmarkMs"), f"No suggestion on tab {i}", 12)
        key("\uE003")
        if i in (1, 5):
            metrics[f"terminal_tab_{i}_ms"] = round(elapsed, 2)
            metrics[f"pss_{i}_tabs_mib"] = pss()
    return metrics


def run_case(package, case, target, fixture, log):
    with tempfile.TemporaryDirectory(prefix="comnd-kb-") as temporary:
        root = Path(temporary)
        stage = root / "bundle"
        subprocess.run(["dpkg-deb", "-x", package, stage], check=True)
        binary = stage / "usr/bin/comnd"
        kb = next((stage / "usr/lib").glob("*/knowledge-base"))
        counts = prepare_catalog(kb, case, target)
        profile = root / "data/com.comnd.app"
        profile.mkdir(parents=True)
        key_file = root / "id"
        fixture.client_key.write_private_key_file(str(key_file))
        (profile / "hosts.json").write_text(json.dumps([
            dict(id=f"kb-benchmark-{i}", display_name=f"Benchmark {i}", hostname="127.0.0.1",
                 port=fixture.server_address[1], username="benchmark", platform=PLATFORM,
                 credential={"type": "ssh_key", "key_path": str(key_file)})
            for i in range(1, 6)
        ]), encoding="utf-8")
        env = dict(os.environ, TAURI_WEBVIEW_AUTOMATION="true",
                   XDG_DATA_HOME=str(root / "data"), XDG_CONFIG_HOME=str(root / "config"),
                   XDG_CACHE_HOME=str(root / "cache"), GDK_BACKEND="x11")
        app_log = profile / "logs/comnd.log"
        with browser(binary, env, log) as (execute, key, driver_pid):
            try:
                return {"case": case, "catalog": counts,
                        **exercise(execute, key, driver_pid, binary, counts, app_log)}
            except (RuntimeError, TimeoutError):
                if app_log.is_file():
                    print("\n".join(app_log.read_text(errors="replace").splitlines()[-25:]), file=log)
                raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path, help="published x86-64 Linux .deb, not an installed path")
    parser.add_argument("--runs", type=int, default=3)
    parser.add_argument("--case", choices=[case for case, _ in CASES])
    parser.add_argument("--log", type=Path, required=True, help="driver diagnostics on failure")
    parser.add_argument("--output", type=Path, required=True, help="raw measurements as JSON lines")
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be positive")
    if len({p.resolve() for p in (args.package, args.log, args.output)}) != 3:
        parser.error("package, --log, and --output must be different files")

    version = subprocess.check_output(["dpkg-deb", "-f", args.package, "Version"], text=True).strip()
    with (FixtureServer(("127.0.0.1", 0), LoopbackSsh) as fixture,
          args.log.open("w", encoding="utf-8") as log,
          args.output.open("w", encoding="utf-8") as output):
        def record(row):
            print(json.dumps(row), file=output, flush=True)

        record({"package_version": version, "sha256": hashlib.sha256(args.package.read_bytes()).hexdigest(),
                "system": platform.platform(), "distro": platform.freedesktop_os_release()["PRETTY_NAME"],
                "machine": platform.machine(), "cores": os.cpu_count()})
        fixture.host_key = paramiko.RSAKey.generate(2048)
        fixture.client_key = paramiko.RSAKey.generate(2048)
        thread = threading.Thread(target=fixture.serve_forever, daemon=True)
        thread.start()
        try:
            for run in range(1, args.runs + 1):
                for case, target in CASES:
                    if args.case is None or args.case == case:
                        record({"run": run, **run_case(args.package, case, target, fixture, log)})
        finally:
            fixture.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
