# SPDX-License-Identifier: GPL-3.0-or-later
"""
bridge/studio_watcher.py - Roblox Studio process detection, port management, and connection monitor.
"""
import asyncio
import json
import os
import subprocess
import sys
import time

from bridge.constants import PORT, STUDIO_MCP_PORT, PRIMARY_SERVER_ID, LOGS_DIR, log, action_banner

try:
    import bridge.launch_studio_mcp as _studio_scan
except Exception:
    try:
        import launch_studio_mcp as _studio_scan
    except Exception:
        _studio_scan = None

STUDIO_PROBE_TOOL = "list_roblox_studios"
STUDIO_STATE_TOOL = "get_studio_state"
NO_PLACE_MARKERS = (
    "doesn't have a place",
    "no place opened",
    "place opened",
    "has disconnected",
    "no active studio",
)

# Every process that belongs to a Studio session. The bridge (WS "kill_all") and
# the native host (popup / action-bar stop) must kill exactly the same set, so
# both the list and the killing live here only.
STUDIO_PROCESS_PATTERNS = (
    "RobloxStudio*",
    "StudioMCP*",
    "Bloxstrap*",
    "RobloxCrashHandler*",
)

# ── Short-lived probe cache ────────────────────────────────────────────────
# The process probes below spawn tasklist / PowerShell / netstat. The 4s watcher
# loop, every status broadcast (one per tool call) and each "is Studio open?"
# branch re-ran them, which is a lot of process churn for an answer that cannot
# change meaningfully inside a couple of seconds.
PROBE_CACHE_TTL_S = 2.0
_probe_cache = {}


def _cached(key, producer, ttl=PROBE_CACHE_TTL_S):
    now = time.time()
    hit = _probe_cache.get(key)
    if hit is not None and now - hit[0] < ttl:
        return hit[1]
    value = producer()
    _probe_cache[key] = (now, value)
    return value


def clear_probe_cache():
    """Drop cached process probes (call after processes were started or killed)."""
    _probe_cache.clear()


def kill_studio_processes() -> list:
    """Force-terminate Roblox Studio, its MCP helper and the launcher.

    Returns the patterns that matched a live process. Two copies of this used to
    exist (bridge/bridge_server.py and bridge/native_host.py) and had already
    drifted apart: the bridge copy lost the quotes around the PowerShell
    wildcards. Callers run this off the event loop via asyncio.to_thread.
    """
    clear_probe_cache()
    killed = []
    for pat in STUDIO_PROCESS_PATTERNS:
        try:
            res = subprocess.run(
                ["taskkill", "/F", "/T", "/IM", pat],
                capture_output=True,
                text=True,
            )
            if res.returncode == 0:
                killed.append(pat)
        except Exception:
            pass

    # Fallback for processes that slip out of the /IM wildcard (Bloxstrap
    # respawns children while the tree is being torn down).
    ps_cmd = (
        'powershell -NoProfile -Command "'
        "Get-Process | Where-Object { "
        "$_.ProcessName -like '*Roblox*' -or "
        "$_.ProcessName -like '*Bloxstrap*' -or "
        "$_.ProcessName -like '*StudioMCP*' "
        '} | Stop-Process -Force -ErrorAction SilentlyContinue"'
    )
    try:
        subprocess.run(ps_cmd, shell=True, capture_output=True)
    except Exception:
        pass

    # The machine just changed: let the next caller re-probe instead of reading
    # "Studio is still running" from the cache for another 2s.
    clear_probe_cache()
    return killed


def port_owner(port: int):
    """(pid, name, path) of process listening on port, or None (Win32 only)."""
    if sys.platform != "win32":
        return None
    out = ""
    for proto in ("TCP", "TCPv6"):
        try:
            out += subprocess.run(
                ["netstat", "-ano", "-p", proto],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=8,
            ).stdout
        except Exception:
            pass
    if not out:
        return None
    pid = None
    needle = f":{port} "
    for line in out.splitlines():
        if "LISTENING" in line and needle in line:
            parts = line.split()
            if parts and parts[-1].isdigit():
                pid = parts[-1]
                break
    if not pid:
        return None
    name, path = "?", ""
    try:
        ps = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-Command",
                f"$p=Get-Process -Id {pid} -ErrorAction SilentlyContinue; if($p){{$p.Name; $p.Path}}",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=8,
        ).stdout.splitlines()
        ps = [l.strip() for l in ps if l.strip()]
        if ps:
            name = ps[0]
            path = ps[1] if len(ps) > 1 else ""
    except Exception:
        pass
    return (pid, name, path)


# ── Studio launch ownership ────────────────────────────────────────────────
# "Stop closes Studio" is only safe when the Studio that is running now is the
# one this install started. A launch marker alone cannot tell that apart: launch
# Studio, close it by hand, reopen it from the desktop, press stop - the marker
# is still there and the old code killed the user's own Studio along with the
# unsaved place in it. The process start time is what separates the two cases.
STUDIO_LAUNCH_EARLY_S = 30    # clock skew / marker written just after spawn
STUDIO_LAUNCH_LATE_S = 180    # Bloxstrap hand-off and the splash screen
STUDIO_MARKER_MAX_AGE_S = 12 * 3600  # older than this, treat the marker as stale

# ONE marker path for every launcher (native host AND bridge.py): a Studio that
# start.bat opened is as much "ours" as one the popup opened, and two path
# constants is how the two launchers would drift apart again.
STUDIO_LAUNCH_MARKER = os.path.join(LOGS_DIR, "studio_launched.marker")


def mark_studio_launched(when=None) -> None:
    """Record that this install is the one opening Studio right now."""
    try:
        os.makedirs(LOGS_DIR, exist_ok=True)
        with open(STUDIO_LAUNCH_MARKER, "w", encoding="utf-8") as f:
            f.write(str(int(time.time() if when is None else when)))
    except Exception:
        pass


def read_studio_launch_marker() -> float:
    """Epoch seconds of the last launch by this install, or 0.0 when absent."""
    try:
        with open(STUDIO_LAUNCH_MARKER, encoding="utf-8") as f:
            return float((f.read() or "0").strip() or 0) or 0.0
    except Exception:
        return 0.0


def clear_studio_launch_marker() -> None:
    try:
        os.remove(STUDIO_LAUNCH_MARKER)
    except Exception:
        pass


def should_close_studio(launched_at, studio_started, now=None) -> bool:
    """True only if the running Studio started within our launch window.

    launched_at      epoch seconds written when this install launched Studio
    studio_started   epoch start time of the Studio running now (None = closed)
    now              injectable clock, for tests
    """
    if not launched_at:
        return False
    now = time.time() if now is None else now
    if now - launched_at > STUDIO_MARKER_MAX_AGE_S:
        return False
    if studio_started is None:
        return False
    return STUDIO_LAUNCH_EARLY_S >= launched_at - studio_started >= -STUDIO_LAUNCH_LATE_S


def studio_process_start_epoch():
    """Epoch start time of the running Roblox Studio, or None (Win32 only).

    Cached for PROBE_CACHE_TTL_S: the ownership check and the status poll ask for
    it far more often than a process can start.
    """
    return _cached("studio_start_epoch", _probe_studio_process_start_epoch)


def _probe_studio_process_start_epoch():
    if sys.platform != "win32":
        return None
    ps = (
        'powershell -NoProfile -Command "'
        "Get-Process -ErrorAction SilentlyContinue | "
        "Where-Object { $_.ProcessName -like 'RobloxStudio*' } | "
        "ForEach-Object { [int64]($_.StartTime.ToUniversalTime() - "
        "(Get-Date '1970-01-01Z').ToUniversalTime()).TotalSeconds }"
        '"'
    )
    try:
        out = subprocess.run(
            ps,
            shell=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=8,
        ).stdout
    except Exception:
        return None
    stamps = []
    for line in (out or "").splitlines():
        line = line.strip()
        if line.isdigit():
            stamps.append(int(line))
    return max(stamps) if stamps else None


def roblox_studio_app_running() -> bool:
    """True if RobloxStudioBeta.exe or RobloxStudio.exe exists in tasklist.

    True / False / None (unknown, non-Windows). Cached - see _cached above.
    """
    return _cached("studio_app", _probe_roblox_studio_app_running)


def _probe_roblox_studio_app_running():
    if sys.platform != "win32":
        return None
    for exe in ("RobloxStudioBeta.exe", "RobloxStudio.exe"):
        try:
            out = subprocess.run(
                ["tasklist", "/FI", f"IMAGENAME eq {exe}"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=8,
            ).stdout
            if exe in out:
                return True
        except Exception:
            return None
    return False


def kill_orphan_studio_mcp() -> None:
    """Kill lingering StudioMCP.exe when no actual Roblox Studio instance is open."""
    if sys.platform != "win32" or roblox_studio_app_running() is not False:
        return
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq StudioMCP.exe"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=8,
        ).stdout
    except Exception:
        return
    if "StudioMCP.exe" not in out:
        return
    log("Cleaning up orphaned StudioMCP.exe without active Studio running...", "yl")
    try:
        subprocess.run(["taskkill", "/F", "/IM", "StudioMCP.exe"], capture_output=True, text=True, timeout=8)
    except Exception as e:
        log(f"could not clean up orphaned StudioMCP.exe: {e}", "rd")


def descendant_pids(root_pid: int) -> set:
    """Set of descendant PIDs of root_pid."""
    if sys.platform != "win32":
        return None
    try:
        out = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-Command",
                'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }',
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        ).stdout
    except Exception:
        return None
    children = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            children.setdefault(int(parts[1]), []).append(int(parts[0]))
    if not children:
        return None
    pids = {int(root_pid)}
    stack = [int(root_pid)]
    while stack:
        for c in children.get(stack.pop(), []):
            if c not in pids:
                pids.add(c)
                stack.append(c)
    return pids


def reclaim_studio_port(client=None, force: bool = False) -> bool:
    """Kill external StudioMCP.exe listening on port 13469."""
    owner = port_owner(STUDIO_MCP_PORT)
    if not owner:
        return False
    pid, name, _ = owner
    if "studiomcp" not in (name or "").lower():
        return False
    try:
        pid_i = int(pid)
    except (TypeError, ValueError):
        return False
    if not force and client is not None and client.proc is not None and client.is_alive():
        tree = descendant_pids(client.proc.pid)
        if tree is None or pid_i in tree:
            return False
    log(f"port {STUDIO_MCP_PORT} held by zombie StudioMCP.exe (pid {pid_i}) - killing it", "yl")
    try:
        subprocess.run(["taskkill", "/F", "/PID", str(pid_i)], capture_output=True, text=True, timeout=8)
        log(f"killed leftover StudioMCP.exe (pid {pid_i})", "cy")
        return True
    except Exception as e:
        log(f"could not kill StudioMCP.exe: {e}", "rd")
        return False


def _process_cmdline(pid: int) -> str:
    if sys.platform != "win32":
        return ""
    try:
        out = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-Command",
                f'(Get-CimInstance Win32_Process -Filter "ProcessId={pid}" -ErrorAction SilentlyContinue).CommandLine',
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=8,
        ).stdout
        return (out or "").strip()
    except Exception:
        return ""


def reclaim_bridge_port() -> bool:
    """Free port 17613 from a previous zombie bridge instance."""
    owner = port_owner(PORT)
    if not owner:
        return False
    pid, name, _ = owner
    try:
        pid_i = int(pid)
    except (TypeError, ValueError):
        return False
    if pid_i == os.getpid():
        return False
    if "python" not in (name or "").lower() and "py" != (name or "").lower():
        return False
    cmdline = _process_cmdline(pid_i)
    if "bridge.py" not in cmdline.lower() and "bridge" not in cmdline.lower():
        return False
    log(f"port {PORT} held by old ZXScript bridge (pid {pid_i}) - terminating it", "yl")
    try:
        subprocess.run(["taskkill", "/F", "/PID", str(pid_i)], capture_output=True, text=True, timeout=8)
        log(f"freed port {PORT}", "cy")
        return True
    except Exception as e:
        log(f"could not kill previous bridge: {e}", "rd")
        return False


def kill_port_squatter() -> tuple:
    """Kill non-Roblox process hijacking Studio MCP port."""
    owner = port_owner(STUDIO_MCP_PORT)
    if owner:
        pid, name, path = owner
        p = (path or "").lower()
        n = (name or "").lower()
        if "roblox" in p or "bloxstrap" in p or "studiomcp" in n or "robloxstudio" in n:
            return False, None
        log(f"port {STUDIO_MCP_PORT} hijacked by '{name}' (pid {pid})", "yl")
        try:
            subprocess.run(["taskkill", "/F", "/PID", str(pid)], capture_output=True, text=True, timeout=8)
            log(f"killed squatter '{name}'", "cy")
            return True, name
        except Exception as e:
            log(f"could not kill '{name}': {e}", "rd")
            return False, name

    for img in ("ropilot-infra-helper.exe", "ropilot-infra.exe", "ropilot.exe"):
        try:
            res = subprocess.run(["taskkill", "/F", "/IM", img], capture_output=True, text=True, timeout=8)
            if res.returncode == 0:
                log(f"killed '{img}' (known squatter)", "cy")
                return True, img
        except Exception:
            continue
    return False, None


def print_squatter_hint(name: str) -> None:
    app = name or "the other app"
    action_banner([
        f"'{app}' conflicts with Roblox Studio MCP port.",
        f"1. Uninstall '{app}' or remove from startup.",
        "2. In Roblox Studio: Assistant Settings > MCP Servers,",
        "   toggle OFF then back ON 'Enable Studio as MCP server'.",
    ])


def print_reregister_hint() -> None:
    action_banner([
        "Roblox Studio MCP re-registration needed:",
        "In Studio: Assistant Settings > MCP Servers,",
        "Turn OFF then ON 'Enable Studio as MCP server'.",
        "Wait ~10s for green status.",
    ])


def check_studio_port() -> bool:
    """Probe whether an unauthorized process is squatting Studio port."""
    owner = port_owner(STUDIO_MCP_PORT)
    if not owner:
        return False
    pid, name, path = owner
    p = (path or "").lower()
    n = (name or "").lower()
    if "roblox" in p or "bloxstrap" in p or "studiomcp" in n or "robloxstudio" in n:
        return False
    log(f"Port {STUDIO_MCP_PORT} is held by non-Roblox process: {name} (pid {pid})", "yl")
    try:
        subprocess.run(["taskkill", "/F", "/PID", str(pid)], capture_output=True, text=True, timeout=8)
        print_reregister_hint()
        return True
    except Exception as e:
        log(f"could not terminate {name}: {e}", "rd")
    return False


def current_studio_exe() -> str:
    if _studio_scan is None:
        return None
    try:
        return _studio_scan.find_studio_mcp()
    except Exception:
        return None


def probe_tool_text(mgr, tool: str):
    with mgr.index_lock:
        entry = mgr.index.get(tool)
    if entry is None:
        return None
    holder, real_name = entry
    if not holder.call_lock.acquire(blocking=False):
        return None
    try:
        if not holder.is_alive():
            return None
        msg = holder._request("tools/call", {"name": real_name, "arguments": {}}, timeout=8)
        if not msg or msg.get("error"):
            return None
        content = msg.get("result", {}).get("content", [])
        return "\n".join(it.get("text", "") for it in content if it.get("type") == "text")
    except Exception:
        return None
    finally:
        holder.call_lock.release()


def probe_studio(mgr) -> dict:
    roblox = mgr.clients.get(PRIMARY_SERVER_ID)
    if roblox is not None and roblox.is_alive() and not roblox.tools_cache:
        return {"app": False, "place": False}
    text = probe_tool_text(mgr, STUDIO_PROBE_TOOL)
    if text is None:
        return {"app": None, "place": None}
    try:
        studios = json.loads(text).get("studios") or []
    except Exception:
        return {"app": None, "place": None}
    if not studios:
        return {"app": False, "place": False}

    state = probe_tool_text(mgr, STUDIO_STATE_TOOL)
    if state is None:
        return {"app": True, "place": None}
    low = state.lower()
    place = not any(m in low for m in NO_PLACE_MARKERS)
    return {"app": True, "place": place}


async def studio_watch(mgr, broadcast_status_func, initial_app: bool, initial_place: bool = None):
    """Continuous supervisor for Roblox Studio attachment and place status."""
    prev_app = initial_app
    prev_place = initial_place
    disconnected_since = None
    last_auto_restart = 0.0
    empty_since = None
    last_reclaim = 0.0
    place_transitions = []
    known_studio_exe = await asyncio.to_thread(current_studio_exe)
    update_suspected = False
    ever_connected = initial_app is True

    while True:
        await asyncio.sleep(4)
        rc0 = mgr.clients.get(PRIMARY_SERVER_ID)
        if rc0 is not None and rc0.is_alive() and not rc0.tools_cache:
            got = False
            try:
                got = bool(await asyncio.to_thread(rc0.refresh_tools, 3))
            except Exception:
                got = False
            if got:
                mgr.rebuild_index()
                log(f"Roblox Studio tools appeared ({len(rc0.tools_cache)}) - attached.", "gr")
                empty_since = None
            else:
                now0 = time.time()
                if empty_since is None:
                    empty_since = now0
                if rc0.saw_foreign_ws_host and now0 - last_reclaim > 180:
                    last_reclaim = now0
                    killed, sname = await asyncio.to_thread(kill_port_squatter)
                    if killed:
                        try:
                            await asyncio.to_thread(mgr.restart, PRIMARY_SERVER_ID)
                        except Exception as e:
                            log(f"restart after squatter kill failed: {e}", "rd")
                        print_squatter_hint(sname)
                        await broadcast_status_func()
                elif now0 - empty_since > 8 and now0 - last_auto_restart > 20 and await asyncio.to_thread(roblox_studio_app_running) is True:
                    last_auto_restart = now0
                    log("Roblox Studio is running but tools are not attached. Auto-reconnecting MCP proxy...", "yl")
                    await asyncio.to_thread(reclaim_studio_port, rc0, True)
                    try:
                        await asyncio.to_thread(mgr.restart, PRIMARY_SERVER_ID)
                        await broadcast_status_func()
                    except Exception as e:
                        log(f"auto-restart of StudioMCP failed: {e}", "rd")
        else:
            empty_since = None

        try:
            st = await asyncio.to_thread(probe_studio, mgr)
        except Exception:
            continue

        app, place = st["app"], st["place"]
        if app is not None and app != prev_app:
            if app is True:
                rc = mgr.clients.get(PRIMARY_SERVER_ID)
                roblox_now = len(rc.tools_cache) if rc else 0
                log(f"Roblox Studio connected - {roblox_now} tools ready.", "gr")
                ever_connected = True
                disconnected_since = None
                update_suspected = False
            else:
                cur_exe = await asyncio.to_thread(current_studio_exe)
                if cur_exe and known_studio_exe and cur_exe != known_studio_exe:
                    ver = os.path.basename(os.path.dirname(cur_exe))
                    log(f"Roblox Studio updated ({ver}). Re-enable MCP server toggle in Studio settings.", "yl")
                    update_suspected = True
                else:
                    log("Roblox Studio disconnected - re-enable its MCP server (toggle off/on).", "yl")
                    update_suspected = False
                known_studio_exe = cur_exe or known_studio_exe
                if ever_connected and disconnected_since is None:
                    disconnected_since = time.time()
            prev_app = app
            await broadcast_status_func()

        now = time.time()
        if app is False and not update_suspected:
            studio_live = await asyncio.to_thread(roblox_studio_app_running)
            if studio_live is True and now - last_auto_restart > 25:
                last_auto_restart = now
                log("Studio is active - reconnecting MCP proxy...", "yl")
                try:
                    await asyncio.to_thread(mgr.restart, PRIMARY_SERVER_ID)
                    await broadcast_status_func()
                except Exception as e:
                    log(f"auto-restart failed: {e}", "rd")
            elif ever_connected and disconnected_since is not None and now - disconnected_since > 20 and now - last_auto_restart > 90:
                last_auto_restart = now
                if studio_live is True:
                    log("Studio is running but MCP plugin not yet registered. Open Assistant Settings > MCP Servers.", "yl")
                else:
                    log("Studio proxy reconnecting...", "yl")
                    try:
                        await asyncio.to_thread(mgr.restart, PRIMARY_SERVER_ID)
                        await broadcast_status_func()
                    except Exception as e:
                        log(f"auto-restart failed: {e}", "rd")

        place_transitions[:] = [t for t in place_transitions if now - t < 90]
        if len(place_transitions) >= 4 and now - last_auto_restart > 90:
            if await asyncio.to_thread(roblox_studio_app_running) is not True:
                last_auto_restart = now
                log("Place status churn detected - restarting proxy...", "yl")
                try:
                    await asyncio.to_thread(mgr.restart, PRIMARY_SERVER_ID)
                    await broadcast_status_func()
                except Exception as e:
                    log(f"proxy restart failed: {e}", "rd")
                place_transitions.clear()

        if place is not None and place != prev_place:
            await asyncio.sleep(1.2)
            try:
                confirm = (await asyncio.to_thread(probe_studio, mgr))["place"]
            except Exception:
                confirm = None
            if confirm is None or confirm != place:
                continue
            if place is True:
                log("Place loaded in Studio.", "gr")
            else:
                log("Place closed (Studio still connected).", "yl")
            prev_place = place
            place_transitions.append(time.time())
            await broadcast_status_func()

