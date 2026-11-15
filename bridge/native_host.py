# SPDX-License-Identifier: GPL-3.0-or-later
"""
ZXScript Native Messaging Host
Allows Chrome Extension to control and auto-launch the local ZXScript Bridge.
Communicates with Chrome via standard stdio binary protocol (uint32 length + JSON).
"""
import json
import os
import struct
import subprocess
import sys
import threading
import time
import winreg

if getattr(sys, "frozen", False):
    HERE = os.path.dirname(os.path.abspath(sys.executable))
else:
    HERE = os.path.dirname(os.path.abspath(__file__))

if sys.platform == "win32":
    import msvcrt
    try:
        msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
        msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)
    except Exception:
        pass

ROOT_DIR = os.path.dirname(HERE)
BRIDGE_PY = os.path.join(HERE, "bridge.py")
EXE_PATH = os.path.join(ROOT_DIR, "ZXScript.exe")
PORT = 17613

LOG_DIR = os.path.join(ROOT_DIR, "logs")
BRIDGE_LOG = os.path.join(LOG_DIR, "bridge_debug.log")
START_LOG = os.path.join(LOG_DIR, "start.log")

# How long a start/stop may take before we report a real failure instead of
# pretending it worked.
START_WAIT_S = 12.0
STOP_WAIT_S = 5.0


def log_host(msg):
    """Write debug diagnostics to logs/native_host.log."""
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        with open(os.path.join(LOG_DIR, "native_host.log"), "a", encoding="utf-8") as f:
            f.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] [{os.getpid()}] {msg}\n")
    except Exception:
        pass


def read_msg():
    """Read a message from Chrome Native Messaging (stdin)."""
    raw_length = sys.stdin.buffer.read(4)
    if len(raw_length) < 4:
        return None
    length = struct.unpack("<I", raw_length)[0]
    payload = sys.stdin.buffer.read(length).decode("utf-8")
    return json.loads(payload)


def send_msg(data):
    """Send a message to Chrome Native Messaging (stdout)."""
    payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(payload)))
    sys.stdout.buffer.write(payload)
    sys.stdout.buffer.flush()


def log_tail(path, lines=6):
    """Last few log lines, used to explain a failed start to the user."""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            rows = f.readlines()[-lines:]
        return " | ".join(r.strip() for r in rows if r.strip())
    except Exception:
        return ""


def find_bridge_pid():
    """PID of the process LISTENING on the bridge port (None when the port is free).

    Parsing the columns instead of trusting the first matching line avoids
    picking the PID of an ESTABLISHED/outgoing socket that merely mentions the
    port (e.g. the extension's own connection to it).
    """
    try:
        out = subprocess.check_output(
            f"netstat -ano -p tcp | findstr :{PORT}",
            shell=True,
            stderr=subprocess.DEVNULL,
        ).decode(errors="ignore")
    except Exception:
        return None

    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 5:
            continue
        local, state, pid = parts[1], parts[3].upper(), parts[4]
        if not local.endswith(f":{PORT}"):
            continue
        if not state.startswith("LISTEN"):
            continue
        try:
            return int(pid)
        except ValueError:
            continue
    return None


def find_python():
    """Find a functional python.exe via registry and known paths."""
    # 1. Registry lookup (fast, no subprocess overhead)
    for root in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        try:
            k = winreg.OpenKey(root, r"Software\Python\PythonCore")
            for i in range(winreg.QueryInfoKey(k)[0]):
                sub = winreg.EnumKey(k, i)
                try:
                    k2 = winreg.OpenKey(k, rf"{sub}\InstallPath")
                    val, _ = winreg.QueryValueEx(k2, "ExecutablePath")
                    winreg.CloseKey(k2)
                    if os.path.isfile(val):
                        winreg.CloseKey(k)
                        return val
                except Exception:
                    pass
            winreg.CloseKey(k)
        except Exception:
            pass

    # 2. LocalAppData scan
    local = os.environ.get("LOCALAPPDATA", "")
    if local:
        for rel in (
            r"Python\pythoncore-3.14-64\python.exe",
            r"Programs\Python\Python314\python.exe",
            r"Programs\Python\Python313\python.exe",
            r"Programs\Python\Python312\python.exe",
            r"Programs\Python\Python311\python.exe",
        ):
            cand = os.path.join(local, rel)
            if os.path.isfile(cand):
                return cand

    return sys.executable if "python" in sys.executable.lower() else "python"


def launch_studio_if_needed():
    """Ensure Roblox Studio is opened if installed and not running."""
    try:
        from bridge.studio_watcher import roblox_studio_app_running, mark_studio_launched
        from bridge.launch_studio_mcp import launch_studio
    except Exception:
        try:
            from studio_watcher import roblox_studio_app_running, mark_studio_launched
            from launch_studio_mcp import launch_studio
        except Exception:
            return False

    if not roblox_studio_app_running():
        ok = launch_studio()
        if ok:
            log_host("Auto-launched Roblox Studio")
            # Remember that WE opened Studio: the stop path only closes a
            # Studio it is allowed to close (see close_studio_if_owned).
            try:
                mark_studio_launched()
            except Exception:
                pass
        return ok
    return True


def start_bridge():
    """Launch bridge.py as a detached background daemon (headless, no CMD window).

    Waits until the port is actually listening so the UI shows a true result:
    the old version answered "started" immediately, so a bridge that died on a
    missing dependency looked like a successful start that then timed out.
    """
    pid = find_bridge_pid()
    if pid:
        log_host(f"Bridge already running (PID {pid})")
        # The bridge outlives a closed Studio and this early return used to skip
        # the launch below, so "start" reported success with no Studio open.
        threading.Thread(target=launch_studio_if_needed, daemon=True).start()
        return {"ok": True, "message": f"Bridge ทำงานอยู่แล้ว (PID {pid})", "pid": pid, "running": True}

    py = find_python()
    log_host(f"find_python returned: {py}")

    # Studio and bridge boot together; launching Studio must not delay the ack.
    threading.Thread(target=launch_studio_if_needed, daemon=True).start()

    env = os.environ.copy()
    env["PYTHONUNBUFFERED"] = "1"
    try:
        # CREATE_NO_WINDOW (0x08000000) | CREATE_NEW_PROCESS_GROUP (0x00000200)
        flags = 0x08000000 | 0x00000200
        proc = subprocess.Popen(
            [py, BRIDGE_PY],
            cwd=HERE,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
            close_fds=True,
            env=env,
        )
    except Exception as e:
        log_host(f"start_bridge error: {e}")
        return {"ok": False, "error": f"เริ่ม Bridge ไม่สำเร็จ: {e}", "running": False}

    deadline = time.time() + START_WAIT_S
    while time.time() < deadline:
        pid = find_bridge_pid()
        if pid:
            log_host(f"Bridge ready (PID {pid}, spawned {proc.pid})")
            return {"ok": True, "message": "Bridge เริ่มทำงานแล้ว", "pid": pid, "running": True}
        code = proc.poll()
        if code is not None:
            tail = log_tail(BRIDGE_LOG) or log_tail(START_LOG)
            detail = f" (exit {code})" + (f" · {tail}" if tail else "")
            log_host(f"Bridge died during startup: {detail}")
            return {
                "ok": False,
                "running": False,
                "error": "Bridge ปิดตัวทันทีหลังเริ่มทำงาน" + detail
                + " · ตรวจสอบไลบรารี websockets (pip install websockets) แล้วดู logs/bridge_debug.log",
            }
        time.sleep(0.2)

    log_host("Bridge did not open its port in time")
    return {
        "ok": False,
        "running": False,
        "error": f"Bridge ไม่เปิดพอร์ต {PORT} ภายใน {int(START_WAIT_S)} วินาที · ดู logs/bridge_debug.log",
    }


def _marker_api():
    """Studio launch-marker helpers - ONE implementation, in studio_watcher.

    Both launchers (this native host and bridge.py) must write the same marker,
    otherwise a Studio opened by start.bat could never be closed by stop while
    the two path constants slowly drifted apart.
    """
    try:
        from bridge.studio_watcher import (
            mark_studio_launched,
            read_studio_launch_marker,
            clear_studio_launch_marker,
        )
    except Exception:
        from studio_watcher import (
            mark_studio_launched,
            read_studio_launch_marker,
            clear_studio_launch_marker,
        )
    return mark_studio_launched, read_studio_launch_marker, clear_studio_launch_marker


def _read_marker():
    return _marker_api()[1]()


def _clear_marker():
    try:
        _marker_api()[2]()
    except Exception:
        pass


def _clear_token():
    try:
        os.remove(os.path.join(LOG_DIR, "bridge.token"))
    except Exception:
        pass


def close_studio_if_owned():
    """Close Roblox Studio only when THIS install is the one that opened it.

    Stop used to leave Studio running, so the next start needed a manual close.
    Killing every Studio the user has open would be worse (unsaved places), so a
    start that actually launches Studio drops a marker and stop consumes it.

    A marker by itself is not proof: launch Studio, close it by hand, reopen it
    from the desktop, press stop - the marker is still there. So the marker's
    timestamp is compared with the start time of the Studio that is running now
    (see studio_watcher.should_close_studio): only a Studio that started inside
    our launch window is ours to close.
    """
    try:
        launched_at = _read_marker()
    except Exception:
        return False
    if not launched_at:
        return False
    try:
        try:
            from bridge.studio_watcher import (
                kill_studio_processes,
                should_close_studio,
                studio_process_start_epoch,
            )
        except Exception:
            from studio_watcher import (
                kill_studio_processes,
                should_close_studio,
                studio_process_start_epoch,
            )
        started = studio_process_start_epoch()
        if not should_close_studio(launched_at, started):
            log_host(
                f"stop_bridge: leaving Studio open (marker={launched_at:.0f}, "
                f"studio_started={started})"
            )
            return False
        killed = kill_studio_processes() or []
        log_host(f"stop_bridge: closed Studio launched by ZXScript {killed}")
        return True
    except Exception as e:
        log_host(f"stop_bridge: closing Studio failed: {e}")
        return False
    finally:
        _clear_marker()


def stop_bridge(close_studio=True):
    """Stop the bridge, its launcher window and the Studio MCP helper.

    Returns the VERIFIED state: the previous version always answered ok even
    when the port was still held, so the UI claimed "stopped" while the process
    kept running.
    """
    # 1. Kill any cmd window with ZXScript title
    try:
        subprocess.run('taskkill /F /FI "WINDOWTITLE eq ZXScript*"', shell=True, capture_output=True)
    except Exception:
        pass

    # 2. Kill the process listening on the port (a few passes: the bridge may
    #    respawn its MCP children while the tree is being torn down).
    for _ in range(3):
        pid = find_bridge_pid()
        if not pid:
            break
        try:
            subprocess.run(f"taskkill /F /T /PID {pid}", shell=True, capture_output=True)
        except Exception:
            pass
        time.sleep(0.35)

    # 3. StudioMCP is owned by the bridge session; a leftover copy keeps the
    #    Studio port busy and breaks the next start.
    try:
        subprocess.run("taskkill /F /IM StudioMCP.exe", shell=True, capture_output=True)
    except Exception:
        pass

    deadline = time.time() + STOP_WAIT_S
    pid = find_bridge_pid()
    while pid and time.time() < deadline:
        time.sleep(0.25)
        pid = find_bridge_pid()

    if pid:
        log_host(f"stop_bridge failed: port still held by PID {pid}")
        return {
            "ok": False,
            "running": True,
            "pid": pid,
            "error": f"ปิด Bridge ไม่สำเร็จ (PID {pid} ยังยึดพอร์ต {PORT} อยู่) กรุณาลองอีกครั้ง",
        }

    _clear_token()
    studio_closed = close_studio_if_owned() if close_studio else False
    log_host(f"Bridge stopped (studio_closed={studio_closed})")
    return {
        "ok": True,
        "message": "ปิด Bridge เรียบร้อยแล้ว" + (" และปิด Studio" if studio_closed else ""),
        "running": False,
        "studio_closed": studio_closed,
    }


def _kill_studio_processes():
    """Kill Studio + helpers through the bridge's single implementation.

    The host also ships as a frozen EXE, so keep the import lazy and tolerate
    both the package and the flat module layout (same pattern as
    launch_studio_if_needed above).
    """
    try:
        from bridge.studio_watcher import kill_studio_processes
    except Exception:
        try:
            from studio_watcher import kill_studio_processes
        except Exception as e:
            log_host(f"kill_studio_processes unavailable: {e}")
            return []
    try:
        return kill_studio_processes() or []
    except Exception as e:
        log_host(f"kill_studio_processes failed: {e}")
        return []


def kill_all_related(kill_bridge=False):
    """Forcefully terminate Roblox Studio, Bloxstrap, StudioMCP, and all related processes."""
    killed = _kill_studio_processes()
    _clear_marker()
    msg = f"Terminated Roblox Studio processes: {', '.join(killed) if killed else 'Clean'}"

    if kill_bridge:
        st = stop_bridge()
        log_host(f"kill_all_related: {msg} (kill_bridge=True, bridge={st.get('running')})")
        return {
            "ok": bool(st.get("ok")),
            "message": msg,
            "killed": killed,
            "running": bool(st.get("running")),
            "error": st.get("error"),
        }

    running = bool(find_bridge_pid())
    log_host(f"kill_all_related: {msg} (kill_bridge=False, bridge={running})")
    return {"ok": True, "message": msg, "killed": killed, "running": running}


def get_token():
    """Per-run bridge token, read from the file bridge.py writes on startup."""
    try:
        with open(os.path.join(LOG_DIR, "bridge.token"), encoding="utf-8") as f:
            token = f.read().strip()
    except Exception:
        token = ""
    if not token:
        return {"ok": False, "error": "ยังไม่มี token ของ Bridge · เปิดระบบใหม่"}
    return {"ok": True, "token": token}


def get_status():
    """Check bridge status."""
    pid = find_bridge_pid()
    autostart = is_autostart_enabled()
    return {"ok": True, "running": bool(pid), "pid": pid, "port": PORT, "autostart": autostart}


def is_autostart_enabled():
    """Check if ZXScript is in HKCU Run registry."""
    try:
        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_READ)
        val, _ = winreg.QueryValueEx(key, "ZXScriptBridge")
        winreg.CloseKey(key)
        return bool(val)
    except Exception:
        return False


def _self_cmd():
    """Command line that can re-enter this host as a CLI launcher."""
    if os.path.isfile(EXE_PATH):
        return f'"{EXE_PATH}"'
    return f'"{find_python()}" "{os.path.abspath(__file__)}"'


def set_autostart(enable: bool):
    """Enable or disable autostart on Windows boot."""
    try:
        key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", 0, winreg.KEY_SET_VALUE | winreg.KEY_READ)
        if enable:
            # The old fallback stored the bare python/bridge path with no action
            # word, so the CLI ignored it and autostart silently did nothing.
            winreg.SetValueEx(key, "ZXScriptBridge", 0, winreg.REG_SZ, _self_cmd() + " start")
        else:
            try:
                winreg.DeleteValue(key, "ZXScriptBridge")
            except FileNotFoundError:
                pass
        winreg.CloseKey(key)
        return {"ok": True, "autostart": enable}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def get_logs(lines=40):
    """Read last N lines of bridge_debug.log."""
    log_file = BRIDGE_LOG
    if not os.path.isfile(log_file):
        return {"ok": True, "logs": "No log file found yet."}
    try:
        with open(log_file, "r", encoding="utf-8", errors="replace") as f:
            all_lines = f.readlines()
            tail = all_lines[-lines:] if len(all_lines) > lines else all_lines
            return {"ok": True, "logs": "".join(tail)}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def handle_action(msg):
    """Map one native-messaging request to a response object."""
    action = msg.get("action", "")
    if action == "start":
        return start_bridge()
    if action == "stop":
        return stop_bridge()
    if action in ("kill", "kill_all", "kill_studio"):
        return kill_all_related(kill_bridge=msg.get("kill_bridge", False))
    if action == "close_studio":
        # Ownership-aware close, used by the normal "หยุดทำงาน" path. It only closes
        # a Studio this install launched (see close_studio_if_owned); force-killing
        # every Studio stays behind the explicit kill action.
        return {
            "ok": True,
            "studio_closed": close_studio_if_owned(),
            "running": bool(find_bridge_pid()),
        }
    if action == "restart":
        # A restart keeps Studio open: Studio is the process we restart the
        # bridge FOR, not something the user asked to close.
        stop_bridge(close_studio=False)
        return start_bridge()
    if action == "token":
        return get_token()
    if action == "status":
        return get_status()
    if action in ("launch_studio", "start_studio"):
        return {"ok": launch_studio_if_needed(), "running": True}
    if action == "autostart":
        return set_autostart(msg.get("enable", True))
    if action == "logs":
        return get_logs(msg.get("lines", 40))
    return {"ok": False, "error": f"Unknown action: {action}"}


def main():
    while True:
        try:
            msg = read_msg()
        except Exception as e:
            # A partial/garbled frame leaves the stdio stream unusable.
            log_host(f"read_msg failed: {e}")
            break
        if msg is None:
            break
        try:
            resp = handle_action(msg)
        except Exception as e:
            log_host(f"action failed: {e}")
            resp = {"ok": False, "error": str(e)}
        try:
            send_msg(resp)
        except Exception as e:
            log_host(f"send_msg failed: {e}")
            break


if __name__ == "__main__":
    log_host(f"Invoked with argv: {sys.argv}")
    if len(sys.argv) > 1:
        tokens = [t.strip().lower() for t in sys.argv[1:]]
        joined = " ".join(tokens)

        if "stop" in tokens:
            res = stop_bridge()
            log_host(f"CLI stop result: {res}")
            sys.exit(0)
        if "kill" in tokens:
            res = kill_all_related(kill_bridge=("bridge" in joined or "all" in joined))
            log_host(f"CLI kill result: {res}")
            try:
                print(json.dumps(res))
            except Exception:
                pass
            sys.exit(0)
        if "status" in tokens:
            st = get_status()
            log_host(f"CLI status result: {st}")
            try:
                print(json.dumps(st))
            except Exception:
                pass
            sys.exit(0)
        if "start" in tokens or "run" in tokens or "zxscript" in joined or joined.endswith("bridge.py"):
            res = start_bridge()
            log_host(f"CLI start result: {res}")
            sys.exit(0)
    main()
