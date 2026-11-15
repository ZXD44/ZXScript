// Node harness for the background.js start/stop lifecycle.
// Run: node zxscript-extension/tests/test-lifecycle.js
// Not shipped. Replays the exact message sequence the popup and the in-page
// action bar use (status -> native_start -> 5s status polls -> kill_all)
// against the REAL service worker, with a fake clock, WebSocket, native host
// and chrome.storage, so the on/off state machine is exercised end to end
// without Chrome, Roblox Studio or killing real processes.
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
const VERBOSE = process.env.ZS_TEST_VERBOSE === "1";

let failures = 0;
function ok(name, cond, extra) {
  if (!cond) failures++;
  console.log((cond ? "PASS" : "FAIL") + "  " + name + (!cond && extra ? "  <<< " + extra : ""));
}

// ── fake clock ────────────────────────────────────────────────────────────
function createClock() {
  let now = 0;
  let seq = 0;
  const tasks = new Map();
  const timers = {
    setTimeout(fn, ms) {
      const id = ++seq;
      tasks.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, every: 0 });
      return id;
    },
    setInterval(fn, ms) {
      const period = Math.max(1, Number(ms) || 1);
      const id = ++seq;
      tasks.set(id, { at: now + period, fn, every: period });
      return id;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
    clearInterval(id) {
      tasks.delete(id);
    },
  };

  async function flush() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await new Promise((r) => setImmediate(r));
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  async function advance(ms) {
    const end = now + ms;
    for (;;) {
      let pick = null;
      let pickId = null;
      for (const [id, t] of tasks) {
        if (t.at <= end && (!pick || t.at < pick.at)) {
          pick = t;
          pickId = id;
        }
      }
      if (!pick) break;
      now = pick.at;
      if (pick.every) pick.at = now + pick.every;
      else tasks.delete(pickId);
      try {
        pick.fn();
      } catch (e) {
        console.error("timer callback threw:", e && e.message);
      }
      await flush();
    }
    now = end;
    await flush();
  }

  return { now: () => now, timers, flush, advance, pending: () => tasks.size };
}

// ── harness ───────────────────────────────────────────────────────────────
async function createHarness(opts = {}) {
  const clock = createClock();
  const bridge = {
    up: !!opts.bridgeUp,
    // Set to "start"/"stop"/"kill" to make the native host hang (no reply).
    silent: "",
    startResp: null,
    stopResp: null,
    killResp: null,
  };
  const sockets = [];
  const storageData = Object.create(null);
  const nativeCalls = [];
  const listeners = { message: [], alarm: [], startup: [], installed: [] };

  function onNative(payload, cb) {
    const action = payload && payload.action;
    nativeCalls.push(action);
    if (bridge.silent && bridge.silent === action) return; // never answers
    if (action === "start") {
      if (bridge.startResp) return cb(bridge.startResp);
      bridge.up = true;
      return cb({ ok: true, running: true, pid: 4242, message: "Bridge เริ่มทำงานแล้ว" });
    }
    if (action === "token") {
      return cb(bridge.tokenResp === null ? { ok: false, error: "no token" } : bridge.tokenResp || { ok: true, token: "test-token" });
    }
    if (action === "close_studio") {
      // Ownership-aware: reports whether a Studio THIS install launched was closed.
      return cb({ ok: true, running: bridge.up, studio_closed: false });
    }
    if (action === "status") return cb({ ok: true, running: bridge.up, pid: bridge.up ? 4242 : null });
    if (action === "stop") {
      if (bridge.stopResp) return cb(bridge.stopResp);
      bridge.up = false;
      return cb({ ok: true, running: false, message: "ปิด Bridge เรียบร้อยแล้ว" });
    }
    if (action === "kill") {
      if (bridge.killResp) return cb(bridge.killResp);
      if (payload && payload.kill_bridge) {
        bridge.up = false;
        return cb({ ok: true, running: false, killed: ["RobloxStudioBeta.exe"] });
      }
      return cb({ ok: true, running: bridge.up, killed: ["RobloxStudioBeta.exe"] });
    }
    if (action === "autostart") return cb({ ok: true, autostart: !!payload.enable });
    if (action === "logs") return cb({ ok: true, logs: "" });
    return cb({ ok: false, error: "unknown action" });
  }

  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      sockets.push(this);
      setImmediate(() => {
        if (this.readyState !== 0) return;
        if (bridge.up) {
          this.readyState = 1;
          if (this.onopen) this.onopen({});
        } else {
          this.readyState = 3;
          if (this.onerror) this.onerror({});
          if (this.onclose) this.onclose({});
        }
      });
    }
    send(data) {
      if (this.readyState !== 1) throw new Error("send on non-open socket");
      const msg = JSON.parse(data);
      this.sent.push(msg);
      // A real bridge answers pings and catalogue requests. Without these
      // replies the service worker's half-open watchdog would (correctly) tear
      // the socket down after 25s and the test would measure that instead of
      // the start/stop logic.
      if (msg.type === "ping") queueMicrotask(() => this.push({ type: "pong", id: msg.id }));
      else if (msg.type === "studio_status") {
        queueMicrotask(() => this.push({ type: "studio_status", id: msg.id, studio: true, studio_app: true, studio_proc: true }));
      } else if (msg.type === "list_tools") {
        queueMicrotask(() => this.push({ type: "tools", id: msg.id, tools: [{ name: "execute_luau" }], mcp_alive: true, servers: [] }));
      }
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      if (this.onclose) this.onclose({});
    }
    push(obj) {
      if (this.readyState !== 1 || !this.onmessage) return;
      this.onmessage({ data: JSON.stringify(obj) });
    }
  }
  FakeWS.OPEN = 1;
  FakeWS.CONNECTING = 0;
  FakeWS.CLOSING = 2;
  FakeWS.CLOSED = 3;

  const chromeMock = {
    runtime: {
      lastError: undefined,
      onMessage: { addListener: (fn) => listeners.message.push(fn) },
      onStartup: { addListener: (fn) => listeners.startup.push(fn) },
      onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
      sendMessage: () => Promise.resolve(),
      getManifest: () => ({ version: "0.0.4" }),
      getURL: (p) => "chrome-extension://test/" + p,
      sendNativeMessage: (_host, payload, cb) => onNative(payload, cb),
    },
    tabs: {
      query: (_q, cb) => cb([]),
      sendMessage: () => Promise.resolve(),
      update: () => {},
    },
    storage: {
      session: {
        get: (k, cb) => cb({ [k]: storageData[k] }),
        set: (obj, cb) => {
          Object.assign(storageData, obj);
          if (cb) cb();
        },
      },
      local: {
        get: (k, cb) => cb({ [k]: storageData[k] }),
        set: (obj, cb) => {
          Object.assign(storageData, obj);
          if (cb) cb();
        },
      },
      onChanged: { addListener: () => {} },
    },
    alarms: { create: () => {}, onAlarm: { addListener: (fn) => listeners.alarm.push(fn) } },
    notifications: { create: () => {}, onClicked: { addListener: () => {} } },
    windows: { update: () => {} },
  };

  const quiet = VERBOSE
    ? console
    : { log: () => {}, warn: () => {}, error: (...a) => console.error(...a) };

  const sandbox = {
    chrome: chromeMock,
    WebSocket: FakeWS,
    console: quiet,
    Date: { now: () => clock.now() },
    setTimeout: clock.timers.setTimeout,
    clearTimeout: clock.timers.clearTimeout,
    setInterval: clock.timers.setInterval,
    clearInterval: clock.timers.clearInterval,
    queueMicrotask,
  };
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: "background.js" });
  await clock.advance(0);

  function sendBg(msg) {
    return new Promise((resolve) => {
      let answered = false;
      const respond = (r) => {
        if (answered) return;
        answered = true;
        resolve(r);
      };
      let ret;
      for (const fn of listeners.message) {
        ret = fn(msg, {}, respond);
        if (ret === true) break;
      }
      if (ret !== true && !answered) resolve(undefined);
    });
  }

  async function call(msg, budget = 40000) {
    let done = false;
    let res;
    sendBg(msg).then((r) => {
      done = true;
      res = r;
    });
    let spent = 0;
    while (!done && spent < budget) {
      await clock.flush();
      if (done) break;
      await clock.advance(100);
      spent += 100;
    }
    await clock.flush();
    if (!done) throw new Error("message never settled: " + JSON.stringify(msg));
    return res;
  }

  return {
    clock,
    bridge,
    sockets,
    storageData,
    nativeCalls,
    listeners,
    call,
    send: sendBg,
    dialCount: () => sockets.length,
    lastSocket: () => sockets[sockets.length - 1],
    resetSocketLog: () => {
      for (const s of sockets) s.sent.length = 0;
    },
  };
}

// Loads core/bridge-state.js with a stubbed transport so its rules can be
// asserted without a browser.
function loadBridgeState(statusFor) {
  const sandbox = {
    window: { ZS: {} },
    chrome: { runtime: { lastError: undefined, sendMessage: (msg, cb) => cb({ ok: false, error: "no background" }) } },
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    Promise,
  };
  sandbox.window.ZS.bg = (msg) => Promise.resolve(statusFor ? statusFor(msg) : { ok: true });
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "core", "bridge-state.js"), "utf8"), sandbox);
  return sandbox.window.ZS.bridgeState;
}

// ── scenarios ─────────────────────────────────────────────────────────────
async function main() {
  const h = await createHarness({ bridgeUp: false });

  // 1. Nobody has started start.bat yet: the extension must not dial, and the
  //    popup must get an immediate "offline" answer.
  ok("bridge down: no socket is dialed", h.dialCount() === 0, "dialed=" + h.dialCount());
  let st = await h.call({ type: "status" });
  ok("bridge down: status says offline", !!st && st.connected === false);

  // 2. Popup "เปิดการเชื่อมต่อ" -> native_start.
  h.bridge.up = true;
  const startRes = await h.call({ type: "native_start" });
  ok("start: native_start reports ok", !!startRes && startRes.ok === true, JSON.stringify(startRes));
  ok("start: exactly one socket dialed", h.dialCount() === 1, "dialed=" + h.dialCount());
  ok(
    "start: socket presents the bridge token",
    /[?&]token=test-token/.test(h.lastSocket().url),
    h.lastSocket().url
  );
  st = await h.call({ type: "status" });
  ok("start: status reports connected", !!st && st.connected === true);
  const first = h.lastSocket();
  ok(
    "start: socket handshake sends studio_status + list_tools",
    first.sent.some((m) => m.type === "studio_status") && first.sent.some((m) => m.type === "list_tools"),
    JSON.stringify(first.sent.map((m) => m.type))
  );

  // 3. Action bar "เริ่มทำงาน" path uses reconnect; must not open a 2nd socket.
  const rec = await h.call({ type: "reconnect" });
  ok("reconnect: still connected, no extra socket", !!rec && rec.connected === true && h.dialCount() === 1, "dialed=" + h.dialCount());

  // 4. Content script polls status every 5s while idle in standby.
  const liveDials = h.dialCount();
  let idleWentOffline = false;
  for (let i = 0; i < 6; i++) {
    await h.clock.advance(5000);
    st = await h.call({ type: "status" });
    if (!st || !st.connected) {
      idleWentOffline = true;
      break;
    }
  }
  ok("idle: stays connected through 30s of polls", !idleWentOffline);
  ok("idle: 30s of 5s status polls never re-dial", h.dialCount() === liveDials, "dialed=" + h.dialCount());

  // 5. sync_memory must resolve from the bridge reply, not by timing out.
  const memP = h.send({ type: "sync_memory" });
  await h.clock.flush();
  const sockA = h.lastSocket();
  const memReq = sockA.sent[sockA.sent.length - 1];
  ok("sync_memory: request reached the bridge", !!memReq && memReq.type === "sync_memory", JSON.stringify(memReq));
  sockA.push({ type: "sync_memory_result", id: memReq && memReq.id, ok: true, message: "synced" });
  const memRes = await Promise.race([memP, new Promise((r) => setTimeout(() => r("TIMEOUT"), 50))]);
  ok("sync_memory: resolves from the reply (no 10s hang)", !!memRes && memRes.ok === true, JSON.stringify(memRes));

  // 6. Emergency "kill Studio" without killing the bridge keeps the socket.
  const killStudio = await h.call({ type: "kill_all", kill_bridge: false });
  ok("kill studio only: bridge stays connected", !!killStudio && st !== null && h.lastSocket().readyState === 1, JSON.stringify(killStudio));
  st = await h.call({ type: "status" });
  ok("kill studio only: status still connected", !!st && st.connected === true);

  // 7. Popup/action-bar "หยุดทำงาน" -> kill_all with kill_bridge.
  h.bridge.up = false;
  const stopRes = await h.call({ type: "kill_all", kill_bridge: true });
  const stopOkForUi = !!stopRes && stopRes.ok !== false && stopRes.running !== true;
  ok("stop: reports success", stopOkForUi, JSON.stringify(stopRes));
  ok("stop: socket is closed", h.sockets[0].readyState === 3, "state=" + h.sockets[0].readyState);
  ok("stop: intent persisted for worker restarts", h.storageData.zsBridgeStopRequested === true);

  // 8. THE regression: nothing may resurrect the connection afterwards.
  const stoppedDials = h.dialCount();
  let resurrected = false;
  for (let i = 0; i < 12; i++) {
    await h.clock.advance(5000);
    st = await h.call({ type: "status" });
    if (!st || st.connected) {
      resurrected = true;
      break;
    }
  }
  ok("stopped: 60s of 5s status polls never re-dial", !resurrected && h.dialCount() === stoppedDials, "dialed=" + h.dialCount());
  ok("stopped: keepalive alarm does not re-dial", (() => {
    h.listeners.alarm.forEach((fn) => fn({ name: "zs-keepalive" }));
    return h.dialCount() === stoppedDials;
  })(), "dialed=" + h.dialCount());
  st = await h.call({ type: "status" });
  ok("stopped: still reported offline", !!st && st.connected === false);
  ok("stopped: status is flagged as an intentional stop (UI wording)", !!st && st.stopped === true);

  // 9. User runs start.bat by hand while the extension is stopped.
  h.bridge.up = true;
  let revived = false;
  for (let i = 0; i < 4 && !revived; i++) {
    await h.clock.advance(5000);
    st = await h.call({ type: "status" });
    revived = !!st && st.connected === true;
  }
  ok("manual start.bat while stopped is picked up", revived, "dialed=" + h.dialCount());
  ok("manual start: stop flag is no longer reported", !!st && st.stopped === false);
  ok("manual start: exactly one new socket", h.dialCount() === stoppedDials + 1, "dialed=" + h.dialCount());
  ok("manual start: stop intent cleared", h.storageData.zsBridgeStopRequested === false);

  // 10. Stop that fails (port still held) must not strand the UI offline.
  h.bridge.stopResp = { ok: false, running: true, error: "ปิด Bridge ไม่สำเร็จ" };
  const badStop = await h.call({ type: "native_stop" });
  ok("failed stop: reports failure + still running", !!badStop && badStop.ok === false && badStop.running === true, JSON.stringify(badStop));
  st = await h.call({ type: "status" });
  ok("failed stop: re-armed instead of staying offline", !!st && st.connected === true, JSON.stringify(st));
  h.bridge.stopResp = null;

  // 11. A stale socket's close event must not wipe the live connection.
  const stale = h.lastSocket();
  const before = h.dialCount();
  stale.readyState = 3;
  if (stale.onclose) stale.onclose({});
  await h.clock.advance(2000);
  st = await h.call({ type: "status" });
  ok("bridge restart: reconnect dialed a fresh socket", h.dialCount() === before + 1 && !!st && st.connected === true, "dialed=" + h.dialCount());
  if (stale.onclose) stale.onclose({}); // duplicate close from the dead socket
  ok("stale close does not clear the live socket", h.lastSocket().readyState === 1 && h.dialCount() === before + 1, "dialed=" + h.dialCount());

  // 12. Hung native host must time out instead of freezing the button forever.
  h.bridge.silent = "start";
  const t0 = Date.now();
  const timedOut = await h.call({ type: "native_start" }, 40000);
  const wall = Date.now() - t0;
  ok("hung native host: native_start returns an error", !!timedOut && timedOut.ok === false && !!timedOut.error, JSON.stringify(timedOut));
  ok("hung native host: still answers status afterwards", !!(await h.call({ type: "status" })), "wallMs=" + wall);
  h.bridge.silent = "";

  // ── notifications: the icon must resolve, otherwise Chrome drops the
  // notification and the user never sees it (silently swallowed exception).
  const bgSrc = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");
  const iconUrls = [...bgSrc.matchAll(/iconUrl:\s*"([^"]+)"/g)].map((m) => m[1]);
  ok("notifications: background declares an icon", iconUrls.length > 0, JSON.stringify(iconUrls));
  ok(
    "notifications: every iconUrl exists relative to the extension root",
    iconUrls.length > 0 && iconUrls.every((u) => fs.existsSync(path.join(__dirname, "..", u))),
    JSON.stringify(iconUrls)
  );

  // ── bridge-state: the single source of truth ───────────────────────────
  const bs = loadBridgeState();
  const PH = bs.PHASE;
  ok(
    "bridge-state: stopped and offline are distinct phases",
    bs.derive({ connected: false, stopped: true }).phase === PH.STOPPED && bs.derive({ connected: false }).phase === PH.OFFLINE
  );
  ok(
    "bridge-state: waiting-studio vs waiting-place",
    bs.derive({ connected: true, studio: false, tools: 0, studioProc: false }).phase === PH.WAITING_STUDIO &&
      bs.derive({ connected: true, studio: false, tools: 0, studioProc: true }).phase === PH.WAITING_PLACE
  );
  ok(
    "bridge-state: ready only with a place or tools",
    bs.derive({ connected: true, tools: 3 }).phase === PH.READY && bs.derive({ connected: true, studio: true }).phase === PH.READY
  );
  ok(
    "bridge-state: action follows the phase",
    bs.derive({ connected: true, tools: 1 }).action === "start" && bs.derive({ connected: false }).action === "connect"
  );

  const failStop = loadBridgeState(() => ({ ok: false, running: true, error: "port busy" }));
  const bsBadStop = await failStop.stop({ killStudio: true });
  ok("bridge-state: a stop that still runs is a failure", bsBadStop.ok === false && !!bsBadStop.error);
  const goodStop = loadBridgeState(() => ({ ok: true, running: false, message: "done" }));
  ok("bridge-state: verified stop is a success", (await goodStop.stop()).ok === true);

  // A plain stop must not ask for kill_all: that path force-terminates every
  // Roblox Studio, including one the user opened themselves (docs/RULES.md 1.4).
  const stopPath = [];
  const ownershipStop = loadBridgeState((msg) => {
    stopPath.push(msg.type);
    return { ok: true, running: false };
  });
  await ownershipStop.stop();
  ok("bridge-state: a plain stop uses the ownership-aware path", stopPath[0] === "native_stop", JSON.stringify(stopPath));

  const emergencyPath = [];
  const emergencyStop = loadBridgeState((msg) => {
    emergencyPath.push(msg.type);
    return { ok: true, running: false };
  });
  await emergencyStop.stop({ killAll: true });
  ok("bridge-state: killAll is still an explicit option", emergencyPath[0] === "kill_all", JSON.stringify(emergencyPath));
  const goodStart = loadBridgeState(() => ({ ok: true, connected: true, pid: 9 }));
  const sr = await goodStart.start();
  ok("bridge-state: start normalizes pid/connected", sr.ok === true && sr.connected === true && sr.pid === 9);

  let polls = 0;
  const flip = loadBridgeState(() => {
    polls++;
    return polls >= 3
      ? { connected: true, studio: true, tools: 4, studioProc: true }
      : { connected: true, studio: false, tools: 0, studioProc: false };
  });
  const wr = await flip.waitForReady({ every: 10, timeoutMs: 800 });
  ok("bridge-state: waitForReady resolves once tools appear", !!wr && wr.ready === true && wr.derived.tools === 4);

  const never = loadBridgeState(() => ({ connected: true, studio: false, tools: 0, studioProc: true }));
  const to = await never.waitForReady({ every: 10, timeoutMs: 60 });
  ok("bridge-state: waitForReady reports a timeout", !!to && to.ok === false && to.timedOut === true);

  const cancelled = loadBridgeState(() => ({ connected: true, studio: true, tools: 1 }));
  const cc = await cancelled.waitForReady({ every: 10, timeoutMs: 500, isCancelled: () => true });
  ok("bridge-state: waitForReady honours cancellation", !!cc && cc.cancelled === true);

  // ── popup "รีสตาร์ต" button ───────────────────────────────────────────
  const ready = { connected: true, studio: true, tools: 5, studioProc: true };
  const restarted = loadBridgeState((msg) => (msg.type === "restart_mcp" ? { ok: true, alive: true, tools: 5 } : ready));
  const rr = await restarted.restart();
  ok("bridge-state: restart succeeds when the bridge acks", rr.ok === true && rr.error === null, JSON.stringify(rr));
  ok("bridge-state: restart reports ready before and after", rr.before === PH.READY && rr.after === PH.READY);

  const restartDown = loadBridgeState((msg) =>
    msg.type === "restart_mcp" ? { ok: false, kind: "disconnected", error: "bridge not connected" } : { connected: false }
  );
  const rd = await restartDown.restart();
  ok("bridge-state: restart while offline is a failure (no fake success)", rd.ok === false && !!rd.error, JSON.stringify(rd));
  ok("bridge-state: failed restart keeps the offline phase", rd.after === PH.OFFLINE);

  const restartStopped = loadBridgeState((msg) =>
    msg.type === "restart_mcp" ? { connected: false, stopped: true } : { connected: false, stopped: true }
  );
  const rs = await restartStopped.restart();
  ok("bridge-state: restart does not resurrect a stopped bridge", rs.ok === false && rs.after === PH.STOPPED, JSON.stringify(rs));

  // ── native host not registered (user never ran start.bat) ──────────────
  const NO_HOST = "Specified native messaging host not found.";
  const noHost = loadBridgeState((msg) => {
    if (msg.type === "native_start" || msg.type === "kill_all" || msg.type === "native_stop") {
      return { ok: false, error: NO_HOST };
    }
    return { connected: false };
  });
  const nhStart = await noHost.start();
  ok("bridge-state: missing native host is a failure", nhStart.ok === false && nhStart.nativeMissing === true, JSON.stringify(nhStart));
  ok("bridge-state: missing native host error names the fix", /start\.bat/.test(String(nhStart.error)), nhStart.error);
  ok("bridge-state: missing native host keeps the connect modal available", nhStart.needModal === true);
  const nhStop = await noHost.stop({ killStudio: true });
  ok("bridge-state: stop with no native host never claims success", nhStop.ok === false && !!nhStop.error, JSON.stringify(nhStop));
  ok("bridge-state: status stays offline after those failures", (await noHost.readStatus()).phase === PH.OFFLINE);

  const hostTimeout = loadBridgeState((msg) =>
    msg.type === "native_start" ? { ok: false, timeout: true, error: "native host ไม่ตอบสนอง (หมดเวลา)" } : { connected: false }
  );
  const ht = await hostTimeout.start();
  ok("bridge-state: hung native host is a failure with a retry hint", ht.ok === false && /start\.bat|ลองใหม่/.test(String(ht.error)), ht.error);

  console.log(failures ? "\n" + failures + " check(s) failed" : "\nall lifecycle checks passed");
  process.exitCode = failures ? 1 : 0;
}

main().catch((e) => {
  console.error("harness crashed:", e);
  process.exitCode = 1;
});
