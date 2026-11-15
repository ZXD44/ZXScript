# SPDX-License-Identifier: GPL-3.0-or-later
"""Bridge socket authentication + Studio launch-marker tests.

Run: python bridge/tests/test_bridge_security.py

Guards two real regressions:
  * ws://127.0.0.1:17613 used to accept ANY client. A WebSocket has no CORS, so
    a page the user visits could dial it and run execute_luau / kill Studio.
    The handshake must now carry this run's token.
  * The launch marker used to live only in the native host while bridge.py
    wrote none, so a Studio opened by start.bat could never be closed by stop.
"""
import asyncio
import json
import os
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, ROOT)

import websockets  # noqa: E402

from bridge import bridge_server as bsv  # noqa: E402
from bridge import studio_watcher as sw  # noqa: E402

failures = 0


def chk(name, cond, extra=""):
    global failures
    print(("PASS  " if cond else "FAIL  ") + name + ("" if cond else f"  -> {extra}"))
    if not cond:
        failures += 1


class _Req:
    def __init__(self, path):
        self.path = path


class _Conn:
    """Minimal stand-in for a server connection (new + legacy attribute shapes)."""

    def __init__(self, path=None, has_request=True):
        if has_request:
            self.request = _Req(path or "")
        else:
            self.path = path or ""


def test_token_parsing():
    chk("token is read from the handshake query", bsv.token_from_path("/?token=abc123") == "abc123")
    chk("token survives other query params", bsv.token_from_path("/?x=1&token=abc123&y=2") == "abc123")
    chk("missing token reads as empty", bsv.token_from_path("/") == "")
    chk("no path at all is not a crash", bsv.token_from_path(None) == "")


def test_authorization_rules():
    tok = "s3cret"
    chk("matching token is authorized", bsv.is_authorized(_Conn("/?token=s3cret"), tok))
    chk("wrong token is rejected", not bsv.is_authorized(_Conn("/?token=nope"), tok))
    chk("missing token is rejected", not bsv.is_authorized(_Conn("/"), tok))
    chk("legacy .path attribute is honoured", bsv.is_authorized(_Conn("/?token=s3cret", has_request=False), tok))
    chk("no token configured keeps the server usable", bsv.is_authorized(_Conn("/"), None))


def test_marker_roundtrip():
    tmp = tempfile.mkdtemp(prefix="zs-marker-")
    original_marker = sw.STUDIO_LAUNCH_MARKER
    original_logs = sw.LOGS_DIR
    sw.STUDIO_LAUNCH_MARKER = os.path.join(tmp, "studio_launched.marker")
    sw.LOGS_DIR = tmp
    try:
        chk("no marker reads as 0", sw.read_studio_launch_marker() == 0.0)
        sw.mark_studio_launched(1_700_000_000)
        chk("marker round-trips the launch time", sw.read_studio_launch_marker() == 1_700_000_000.0)
        sw.clear_studio_launch_marker()
        chk("cleared marker reads as 0 again", sw.read_studio_launch_marker() == 0.0)
    finally:
        sw.STUDIO_LAUNCH_MARKER = original_marker
        sw.LOGS_DIR = original_logs


class FakeMgr:
    """Just enough of MCPManager for the status snapshot (no MCP, no subprocess)."""

    def __init__(self):
        self.clients = {}
        self.index = {}
        self.index_lock = threading.Lock()

    def any_alive(self):
        return False

    def health(self):
        return []

    def list_tools(self, refresh=False):
        return []


async def _run_socket_checks(port, token):
    # 1. No token: closed, and not even the status snapshot is leaked.
    unauth_closed = False
    unauth_payload = None
    try:
        async with websockets.connect(f"ws://127.0.0.1:{port}/") as ws:
            unauth_payload = await asyncio.wait_for(ws.recv(), 5)
    except Exception:
        unauth_closed = True
    chk("unauthenticated socket is closed", unauth_closed and unauth_payload is None, str(unauth_payload))

    # 2. A wrong token is just as useless.
    wrong_closed = False
    try:
        async with websockets.connect(f"ws://127.0.0.1:{port}/?token=wrong") as ws:
            await asyncio.wait_for(ws.recv(), 5)
    except Exception:
        wrong_closed = True
    chk("wrong token is closed", wrong_closed)

    # 3. The token the native host hands the extension works end to end.
    async with websockets.connect(f"ws://127.0.0.1:{port}/?token={token}") as ws:
        hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
        chk("authorized socket gets the status snapshot", hello.get("type") == "connected", str(hello)[:120])
        await ws.send(json.dumps({"type": "ping", "id": 7}))
        pong = json.loads(await asyncio.wait_for(ws.recv(), 5))
        chk("authorized socket can round-trip messages", pong.get("type") == "pong" and pong.get("id") == 7, str(pong))


async def main_async():
    token = "run-token"
    bsv.set_auth_token(token)
    original_probe = bsv.roblox_studio_app_running
    # Offline-only probe: no tasklist / PowerShell during the test.
    bsv.roblox_studio_app_running = lambda: False
    mgr = FakeMgr()
    server = await websockets.serve(lambda ws: bsv.handler(ws, mgr), "127.0.0.1", 0)
    try:
        port = server.sockets[0].getsockname()[1]
        await _run_socket_checks(port, token)
    finally:
        server.close()
        await server.wait_closed()
        bsv.roblox_studio_app_running = original_probe
        bsv.set_auth_token(None)


def main():
    print("=== Running bridge security tests ===")
    test_token_parsing()
    test_authorization_rules()
    test_marker_roundtrip()
    asyncio.run(main_async())
    print("\n" + ("All bridge security checks passed" if not failures else f"{failures} check(s) FAILED"))
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
