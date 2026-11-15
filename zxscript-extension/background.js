// SPDX-License-Identifier: GPL-3.0-or-later
// background.js - service worker.
// Owns ONE resilient WebSocket to the local bridge (ws://127.0.0.1:PORT).
// Keeping the socket here (not in the content script) avoids https->ws mixed
// content issues and centralises reconnect / timeout logic.
//
// Contract with content.js: every sendMessage ALWAYS gets a response object,
// even when the bridge is offline. The agentic loop must never hang waiting.

const PORT = 17613;
const URL = `ws://127.0.0.1:${PORT}`;
const NATIVE_HOST = "com.zxd44.zxscript";

// Chat sites where a ZXScript provider content script runs. Status pushes go
// to every tab matching these. Add the new provider's URL pattern here (and in
// manifest.json content_scripts + host_permissions) when integrating another AI.
const PROVIDER_URLS = ["https://chat.deepseek.com/*", "https://deepseek.com/*", "https://chatgpt.com/*", "https://chat.openai.com/*", "https://gemini.google.com/*", "https://www.kimi.ai/*", "https://kimi.ai/*", "https://chat.z.ai/*", "https://z.ai/*", "https://www.z.ai/*", "https://chat.qwen.ai/*", "https://arena.ai/*", "https://www.meta.ai/*", "https://meta.ai/*", "https://claude.ai/*"];

const RECONNECT_MIN = 1000;
const RECONNECT_MAX = 15000;
const HEARTBEAT_MS = 10000;
// If no message (incl. pong) arrives within this window while we believe we're
// connected, the socket is half-open: force a reconnect instead of letting
// pending requests slowly time out.
const STALE_SOCKET_MS = 25000;
const REQUEST_TIMEOUT_DEFAULT = 130000; // a bit above the 120s tool timeout
// While the user has the bridge OFF we still need to notice a manual start.bat,
// but spawning the native host on every status poll would be wasteful.
const STOP_PROBE_MS = 10000;

let ws = null;
let connected = false;
let reconnectDelay = RECONNECT_MIN;
let reconnectTimer = null;
let heartbeatTimer = null;
let lastMessageAt = 0; // timestamp of the last frame received from the bridge
let nextId = 1;
const pending = new Map(); // id -> {resolve, timer}
let toolsCache = [];
let mcpAlive = false;
let serversCache = [];
// true/false = a PLACE is loaded and usable in Roblox Studio; null = unknown.
// The MCP process stays alive when Studio is closed or its MCP option is off,
// so this is probed separately (bridge "studio_status").
let studioConnected = null;
// true/false = a Roblox Studio app is connected to the MCP server at all; null =
// unknown. studioApp=true with studioConnected=false means "Studio open but no
// place"; studioApp=false means "Studio closed OR its MCP option disabled".
let studioApp = null;
// true/false = a Roblox Studio WINDOW/PROCESS exists on this machine (checked
// bridge-side via tasklist); null = unknown/old bridge. Distinguishes the two
// studioApp=false sub-cases the UI must word differently: Studio genuinely not
// launched ("open Roblox Studio") vs Studio OPEN but its MCP plugin never
// registered with the bridge - the documented fix for the latter is opening
// Assistant Settings > MCP Servers inside Studio (validated live 3x), which
// "open Roblox Studio" wording completely fails to convey.
let studioProc = null;

// ── User intent gate (why "off" must really mean off) ──────────────────────
// Every provider tab polls {type:"status"} every 5s and the keepalive alarm
// fires every 15s; both used to call connect() unconditionally. So right after
// the user pressed stop the socket came back on its own, Chromium spammed
// ERR_CONNECTION_REFUSED and the bar flipped online/offline forever.
// While this flag is set we never dial the socket unless the user asks for it
// (start / reconnect) or the bridge is genuinely listening again.
// It is mirrored into storage.session so it survives an MV3 worker restart.
const STOP_FLAG_KEY = "zsBridgeStopRequested";
let stopRequested = false;
let stopProbeAt = 0;

function storageArea() {
  try {
    if (chrome.storage && chrome.storage.session) return chrome.storage.session;
  } catch {}
  try {
    return (chrome.storage && chrome.storage.local) || null;
  } catch {
    return null;
  }
}

function setStopRequested(on) {
  stopRequested = !!on;
  stopProbeAt = 0;
  try {
    const area = storageArea();
    if (area) area.set({ [STOP_FLAG_KEY]: stopRequested });
  } catch {}
}

// Hydrated before the first connect() so a worker restart cannot forget that
// the user turned the bridge off.
const stopFlagReady = new Promise((resolve) => {
  try {
    const area = storageArea();
    if (!area || !area.get) return resolve();
    area.get(STOP_FLAG_KEY, (r) => {
      if (!chrome.runtime.lastError) stopRequested = !!(r && r[STOP_FLAG_KEY]);
      resolve();
    });
  } catch {
    resolve();
  }
});

function log(...a) {
  console.log("[zs-bg]", ...a);
}

// ── native messaging (always settles: timeout / host missing / empty reply) ──
function nativeMessage(payload, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, timeout: true, error: "native host ไม่ตอบสนอง (หมดเวลา)" });
    }, timeoutMs);
    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST, payload, (resp) => {
        const err = chrome.runtime.lastError;
        if (err) finish({ ok: false, error: err.message });
        else finish(resp || { ok: false, error: "native host ส่งข้อมูลว่างกลับมา" });
      });
    } catch (e) {
      finish({ ok: false, error: String((e && e.message) || e) });
    }
  });
}

// true = listening, false = not running, null = unknown (host not installed).
async function checkBridgeRunning() {
  const resp = await nativeMessage({ action: "status" }, 4000);
  if (!resp || typeof resp.running !== "boolean") return null;
  return resp.running;
}

// ── WebSocket lifecycle ─────────────────────────────────────────────────
let isConnecting = false;

// The bridge only accepts a socket that presents the token it writes on every
// start. A WebSocket has no CORS, so without this any page the user visits
// could dial ws://127.0.0.1:17613 and run execute_luau. The token is fetched
// through the native host, which a web page cannot reach.
let bridgeToken = null;
let tokenProbeAt = 0;

async function bridgeAuthToken() {
  if (bridgeToken) return bridgeToken;
  // Guards against a fetch storm, but 0 means "never probed" - treating it as
  // "just probed" made the first fetch impossible whenever now() < 5000.
  if (tokenProbeAt && Date.now() - tokenProbeAt < 5000) return null;
  tokenProbeAt = Date.now();
  const resp = await nativeMessage({ action: "token" }, 5000);
  if (resp && resp.ok && resp.token) bridgeToken = String(resp.token);
  return bridgeToken;
}

function dial() {
  let sock;
  try {
    const url = bridgeToken ? `${URL}/?token=${encodeURIComponent(bridgeToken)}` : URL;
    sock = new WebSocket(url);
  } catch (e) {
    log("WebSocket ctor failed", e);
    scheduleReconnect();
    return;
  }
  ws = sock;

  sock.onopen = () => {
    if (ws !== sock) {
      try { sock.close(); } catch {}
      return;
    }
    connected = true;
    reconnectDelay = RECONNECT_MIN;
    lastMessageAt = Date.now();
    log("connected to bridge");
    startHeartbeat();
    send({ type: "studio_status" }).catch(() => {});
    send({ type: "list_tools" }).catch(() => {});
    broadcastStatus();
  };

  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    lastMessageAt = Date.now();
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleBridgeMessage(msg);
  };

  sock.onclose = () => {
    // A replaced or intentionally dropped socket must not touch live state:
    // that is what used to wipe the new connection's status right after a
    // restart and re-arm the reconnect loop after a stop.
    if (ws !== sock) return;
    ws = null;
    connected = false;
    mcpAlive = false;
    // The bridge regenerates its token and rejects the old one: refetch before
    // the next dial instead of reconnecting with a dead token forever.
    bridgeToken = null;
    tokenProbeAt = 0;
    studioConnected = null;
    studioApp = null;
    studioProc = null;
    serversCache = [];
    stopHeartbeat();
    failAllPending("bridge connection closed");
    broadcastStatus();
    scheduleReconnect();
  };

  sock.onerror = () => {
    // Expected when bridge (start.bat) is offline. onclose handles backoff.
    log("คุณต้องเปิด start.bat ก่อนสิ! (ยังไม่พบ Bridge Server ที่ ws://127.0.0.1:" + PORT + ")");
  };
}

async function connect(force = false) {
  await stopFlagReady;
  if (isConnecting || (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING))) {
    return;
  }
  clearTimeout(reconnectTimer);

  if (stopRequested && !force) {
    // Stay off unless something is actually listening (user ran start.bat).
    if (Date.now() - stopProbeAt < STOP_PROBE_MS) return;
    stopProbeAt = Date.now();
    const running = await checkBridgeRunning();
    if (running !== true) return;
    stopRequested = false;
    setStopRequested(false);
    force = true;
  }
  if (connected && ws && ws.readyState === WebSocket.OPEN) return;

  isConnecting = true;
  try {
    // If native messaging host is available, verify bridge is active first.
    // This avoids Chromium logging net::ERR_CONNECTION_REFUSED to chrome://extensions.
    if (!force) {
      const isRunning = await checkBridgeRunning();
      if (isRunning === false) {
        if (connected) {
          connected = false;
          broadcastStatus();
        }
        scheduleReconnect();
        return;
      }
    }
    await bridgeAuthToken();
    dial();
  } finally {
    isConnecting = false;
  }
}

// Tear the socket down on purpose. Setting ws = null first makes the pending
// onclose a no-op (identity guard), so it cannot schedule a reconnect.
function dropSocket(reason) {
  stopHeartbeat();
  const sock = ws;
  ws = null;
  connected = false;
  mcpAlive = false;
  studioConnected = null;
  studioApp = null;
  studioProc = null;
  serversCache = [];
  reconnectDelay = RECONNECT_MIN;
  lastMessageAt = 0;
  failAllPending(reason);
  if (sock) {
    try { sock.close(); } catch {}
  }
}

function scheduleReconnect() {
  if (stopRequested) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => connect(), reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 1.7, RECONNECT_MAX);
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (connected) {
      // Half-open socket: the WS still reports OPEN but nothing comes through.
      // The pong (and every other frame) refreshes lastMessageAt; if it has
      // gone stale, drop the dead socket so onclose triggers a reconnect.
      if (lastMessageAt && Date.now() - lastMessageAt > STALE_SOCKET_MS) {
        log("socket stale, forcing reconnect");
        try { ws.close(); } catch {}
        return;
      }
      // Keeps the MV3 service worker alive AND detects a half-open socket.
      send({ type: "ping" }).catch(() => {});
      refreshStudioStatus();
    }
  }, HEARTBEAT_MS);
}

function stopHeartbeat() {
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

// Resolve once the socket is OPEN, or false after `timeout` ms.
function waitForConnection(timeout = 8000) {
  return new Promise((resolve) => {
    if (connected && ws && ws.readyState === WebSocket.OPEN) return resolve(true);
    // Never block a caller for seconds when the user explicitly turned us off.
    if (stopRequested) return resolve(false);
    connect(); // nudge a (re)connection - important after a worker wake-up
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (connected && ws && ws.readyState === WebSocket.OPEN) {
        clearInterval(iv);
        resolve(true);
      } else if (Date.now() - t0 > timeout) {
        clearInterval(iv);
        resolve(false);
      }
    }, 100);
  });
}

// ── request/response over the socket ────────────────────────────────────
async function send(obj, timeout = REQUEST_TIMEOUT_DEFAULT) {
  // The MV3 service worker can be suspended; the first message after a wake-up
  // arrives before the socket has re-opened. Wait for it instead of failing -
  // otherwise Kimi wrongly hears "bridge offline".
  if (!connected || !ws || ws.readyState !== WebSocket.OPEN) {
    if (stopRequested) return { ok: false, kind: "disconnected", error: "ระบบเชื่อมต่อถูกปิดโดยผู้ใช้" };
    await waitForConnection(8000);
  }
  return new Promise((resolve) => {
    if (!connected || !ws || ws.readyState !== WebSocket.OPEN) {
      resolve({ ok: false, kind: "disconnected", error: "bridge not connected" });
      return;
    }
    const id = nextId++;
    const payload = { ...obj, id };
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        resolve({ ok: false, kind: "timeout", error: "bridge did not respond in time" });
      }
    }, timeout);
    pending.set(id, { resolve, timer });
    try {
      ws.send(JSON.stringify(payload));
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      resolve({ ok: false, kind: "disconnected", error: String(e) });
    }
  });
}

// Ask the bridge whether a Roblox Studio instance is actually connected to the
// MCP server. Broadcasts only on change so the UI updates promptly but quietly.
let studioProbing = false;
async function refreshStudioStatus() {
  if (studioProbing || !connected) return;
  studioProbing = true;
  try {
    const r = await send({ type: "studio_status" }, 12000);
    const v = r && r.ok && typeof r.studio === "boolean" ? r.studio : null;
    if (v !== studioConnected) {
      studioConnected = v;
      broadcastStatus();
    }
  } finally {
    studioProbing = false;
  }
}

function handleBridgeMessage(msg) {
  if ("studio" in msg && (typeof msg.studio === "boolean" || msg.studio === null)) {
    studioConnected = msg.studio;
  }
  if ("studio_app" in msg && (typeof msg.studio_app === "boolean" || msg.studio_app === null)) {
    studioApp = msg.studio_app;
  }
  if ("studio_proc" in msg && (typeof msg.studio_proc === "boolean" || msg.studio_proc === null)) {
    studioProc = msg.studio_proc;
  }
  if (msg.type === "studio_status") {
    resolvePending(msg.id, { ok: true, studio: studioConnected });
    broadcastStatus();
    return;
  }
  if (msg.type === "connected") {
    mcpAlive = !!msg.mcp_alive;
    if (Array.isArray(msg.tools)) toolsCache = msg.tools;
    if (Array.isArray(msg.servers)) serversCache = msg.servers;
    broadcastStatus();
    return;
  }
  if (msg.type === "pong") {
    resolvePending(msg.id, { ok: true });
    return;
  }
  if (msg.type === "tools") {
    if (Array.isArray(msg.tools)) toolsCache = msg.tools;
    if (Array.isArray(msg.servers)) serversCache = msg.servers;
    mcpAlive = !!msg.mcp_alive;
    resolvePending(msg.id, { ok: true, tools: toolsCache });
    broadcastStatus();
    return;
  }
  if (msg.type === "tool_result") {
    resolvePending(msg.id, msg.ok
      ? { ok: true, text: msg.text, images: msg.images || [] }
      : { ok: false, kind: msg.kind, error: msg.error });
    return;
  }
  if (msg.type === "sync_memory_result") {
    // Without this the caller waited out the full 10s timeout and reported a
    // failure even when the memory sync had worked.
    resolvePending(msg.id, { ok: !!msg.ok, text: msg.message, error: msg.ok ? undefined : (msg.message || "sync failed") });
    return;
  }
  if (msg.type === "kill_result") {
    resolvePending(msg.id, { ok: !!msg.ok, killed: msg.killed, message: msg.message, error: msg.error });
    return;
  }
  if (msg.type === "mcp_status") {
    mcpAlive = !!msg.alive;
    if (Array.isArray(msg.tools)) toolsCache = msg.tools;
    if (Array.isArray(msg.servers)) serversCache = msg.servers;
    resolvePending(msg.id, { ok: !!msg.ok, alive: msg.alive, error: msg.error });
    broadcastStatus();
    return;
  }
  if (msg.type === "server_changed") {
    // The bridge acks, then restarts itself to reload config.json. The socket
    // will drop right after this - the content script shows a spinner until the
    // reconnect lands and a fresh status arrives.
    resolvePending(msg.id, { ok: !!msg.ok, error: msg.error, restarting: !!msg.restarting });
    return;
  }
  if (msg.type === "error") {
    resolvePending(msg.id, { ok: false, error: msg.error });
    return;
  }
}

function resolvePending(id, value) {
  const p = pending.get(id);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(id);
  p.resolve(value);
}

function failAllPending(reason) {
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.resolve({ ok: false, kind: "disconnected", error: reason });
  }
  pending.clear();
}

// ── status push to any open provider tab + popup ─────────────────────────
function statusObj() {
  // `stopped` lets the UI say "ปิดการเชื่อมต่ออยู่" instead of blaming start.bat
  // when the user turned the bridge off on purpose.
  return { ok: true, type: "zs-status", connected, stopped: stopRequested, mcpAlive, studio: studioConnected, studioApp, studioProc, tools: toolsCache.length, servers: serversCache };
}

function broadcastStatus() {
  const s = statusObj();
  chrome.runtime.sendMessage(s).catch(() => {});
  try {
    // Only provider tabs render this; querying the whole profile woke up every
    // unrelated content script for nothing.
    chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
      if (chrome.runtime.lastError || !tabs) return;
      for (const t of tabs) {
        if (t && t.id) chrome.tabs.sendMessage(t.id, s).catch(() => {});
      }
    });
  } catch {}
}

// ── messages from content.js / popup.js ─────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case "status": {
        if (!connected) {
          connect();
          await waitForConnection(1200);
        }
        sendResponse(statusObj());
        break;
      }
      case "list_tools": {
        // Prefer a live refresh; fall back to cache so the loop never stalls.
        // 10s, not 25s: a catalogue request only blocks this long when one of the
        // MCP servers is dead (typically Roblox in a degraded, Blender-only
        // session), and in that exact case we already hold a perfectly good cached
        // catalogue. Waiting the full 25s just froze the boot for no new data.
        const r = await send({ type: "list_tools" }, 10000);
        if (r.ok) sendResponse({ ok: true, tools: r.tools });
        else sendResponse({ ok: toolsCache.length > 0, tools: toolsCache, error: r.error });
        break;
      }
      case "call_tool": {
        const timeout = (msg.timeout || 120000) + 10000;
        const r = await send(
          { type: "call_tool", name: msg.name, arguments: msg.arguments, timeout: msg.timeout },
          timeout
        );
        sendResponse(r);
        break;
      }
      case "restart_mcp": {
        const r = await send({ type: "restart_mcp" }, 30000);
        sendResponse(r);
        break;
      }
      case "add_server": {
        const r = await send({
          type: "add_server", server_id: msg.server_id,
          command: msg.command, args: msg.args, env: msg.env,
        }, 15000);
        sendResponse(r);
        break;
      }
      case "remove_server": {
        const r = await send({ type: "remove_server", server_id: msg.server_id }, 15000);
        sendResponse(r);
        break;
      }
      case "sync_memory": {
        try {
          const r = await send({ type: "sync_memory" }, 10000);
          sendResponse(r || { ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: (err && err.message) || String(err) });
        }
        break;
      }
      case "zs_error_notify": {
        if (chrome.notifications) {
          try {
            chrome.notifications.create("zs-err-" + Date.now(), {
              type: "basic",
              // Icon paths are relative to the extension root, but the files live
              // in icons/ - "icon-128.png" resolved to nothing, so every
              // notification failed silently and the user never saw a single one.
              iconUrl: "icons/icon-128.png",
              title: msg.title || "ZXScript ตรวจพบ Error",
              message: (msg.message || "มีข้อผิดพลาดเกิดขึ้น คลิกเพื่อดู").slice(0, 100),
              priority: 2,
              requireInteraction: true
            });
          } catch {}
        }
        sendResponse({ ok: true });
        break;
      }
      case "show_notification": {
        if (chrome.notifications) {
          try {
            chrome.notifications.create("zs-done-" + Date.now(), {
              type: "basic",
              iconUrl: "icons/icon-128.png",
              title: msg.title || "ZXScript × Roblox Studio",
              message: msg.message || "ทำงานและรันคำสั่งเสร็จเรียบร้อยแล้ว!",
              priority: 2,
              requireInteraction: false
            });
          } catch {}
        }
        sendResponse({ ok: true });
        break;
      }
      case "reconnect": {
        // Explicit user intent (start button / delete-bar retry): re-arm.
        setStopRequested(false);
        reconnectDelay = RECONNECT_MIN;
        connect(true);
        await waitForConnection(2500);
        sendResponse(statusObj());
        break;
      }
      case "native_start": {
        // Starting is always explicit, so any previous stop intent is cleared.
        setStopRequested(false);
        reconnectDelay = RECONNECT_MIN;
        bridgeToken = null;
        tokenProbeAt = 0;
        const resp = await nativeMessage({ action: "start" }, 16000);
        if (!resp || resp.ok !== true) {
          const err = (resp && resp.error) || "Native host did not respond";
          log("native_start failed:", err);
          // Do NOT open zxscript://start via chrome.tabs.create: that triggers the browser's native
          // "เปิด Windows Command Processor ไหม" dialog. Return status so UI shows our custom CSS modal.
          sendResponse({ ok: false, error: err, needModal: true, running: false });
          break;
        }
        connect(true);
        await waitForConnection(3000);
        broadcastStatus();
        sendResponse({ ok: true, running: true, connected, message: "Bridge เริ่มทำงานเรียบร้อยแล้ว", ...resp });
        break;
      }
      case "native_stop": {
        setStopRequested(true);
        dropSocket("bridge stopped by user");
        const resp = await nativeMessage({ action: "stop" }, 10000);
        if (resp && resp.running === true) {
          // Stop did not take effect (port still held): don't strand the UI in
          // a fake "offline" state, hand control back to the reconnect loop.
          setStopRequested(false);
          connected = false;
          connect(true);
          sendResponse({ ok: false, running: true, error: resp.error || "ปิด Bridge ไม่สำเร็จ (ยังทำงานอยู่)" });
          break;
        }
        broadcastStatus();
        sendResponse({ ok: !!(resp && resp.ok !== false), running: false, ...(resp || {}) });
        break;
      }
      case "studio_close_owned": {
        // A normal "หยุดทำงาน" may only close the Studio this install launched
        // (docs/RULES.md 1.4). The native host owns that decision and verifies
        // the launch marker against the running process start time.
        const resp = await nativeMessage({ action: "close_studio" }, 15000);
        broadcastStatus();
        sendResponse({
          ok: !!(resp && resp.ok !== false),
          studioClosed: !!(resp && resp.studio_closed),
          running: resp && resp.running,
          error: resp && resp.error,
        });
        break;
      }
      case "kill_all":
      case "native_kill": {
        log("kill_all requested from tab/popup");
        const killBridge = !!msg.kill_bridge;
        if (killBridge) setStopRequested(true);
        failAllPending("ยกเลิกการทำงานและปิดโปรแกรมโดยผู้ใช้");

        if (ws && connected) {
          try {
            ws.send(JSON.stringify({ type: "kill_all", kill_bridge: killBridge }));
          } catch {}
        }
        // Only tear the socket down when the bridge itself is going away;
        // stopping the heartbeat otherwise left the worker without a keepalive
        // and without half-open detection until the next reconnect.
        if (killBridge) dropSocket("bridge killed by user");

        const resp = await nativeMessage({ action: "kill", kill_bridge: killBridge }, 25000);
        broadcastStatus();
        sendResponse({
          ok: !!(resp && resp.ok !== false),
          killed: true,
          running: killBridge ? false : (resp && resp.running),
          error: resp && resp.error,
          message: "ปิดโปรแกรม Roblox Studio และโปรเซสที่เกี่ยวข้องทั้งหมดแล้ว",
          ...(resp || {}),
        });
        break;
      }
      case "native_status": {
        const resp = await nativeMessage({ action: "status" }, 5000);
        sendResponse(resp || { ok: false, error: "native host ไม่ตอบสนอง" });
        break;
      }
      case "native_autostart": {
        const resp = await nativeMessage({ action: "autostart", enable: !!msg.enable }, 8000);
        sendResponse(resp || { ok: false, error: "native host ไม่ตอบสนอง" });
        break;
      }
      case "native_logs": {
        const resp = await nativeMessage({ action: "logs", lines: msg.lines || 50 }, 8000);
        sendResponse(resp || { ok: false, error: "native host ไม่ตอบสนอง" });
        break;
      }
      default:
        sendResponse({ ok: false, error: "unknown message" });
    }
  })();
  return true; // async sendResponse
});

// Click notification to focus active provider tab
if (chrome.notifications && chrome.notifications.onClicked) {
  chrome.notifications.onClicked.addListener(() => {
    chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
      if (tabs && tabs[0]) {
        chrome.tabs.update(tabs[0].id, { active: true });
        if (tabs[0].windowId) chrome.windows.update(tabs[0].windowId, { focused: true });
      }
    });
  });
}

// Wake/keepalive hooks.
chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => connect());

if (chrome.alarms) {
  try {
    chrome.alarms.create("zs-keepalive", { periodInMinutes: 0.25 });
    chrome.alarms.onAlarm.addListener((alarm) => {
      // Respect the stop flag: an alarm must never resurrect a stopped bridge.
      if (alarm.name === "zs-keepalive" && !connected && !stopRequested) {
        connect();
      }
    });
  } catch {}
}

connect();
