// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * core/bridge-state.js - Single source of truth for the bridge ON/OFF state.
 *
 * BEFORE: the rule "is Roblox Studio ready?" (connected && (studio || tools>0))
 * and the meaning of a start/stop reply were re-implemented in the action bar,
 * the menu, the connect modal, the popup and background.js - seven copies that
 * drifted apart (the popup once showed "stopped" after a failed stop).
 *
 * AFTER: background.js still OWNS the socket and the persisted user intent
 * (it must - the MV3 worker is the only thing alive in the background), but
 * every surface READS one derived view through derive() and CHANGES the state
 * through start() / stop() / reconnect(). No UI file should send native_*
 * messages directly anymore.
 *
 * Consumers: core/ui-bar.js, core/ui-menu.js, core/ui-modals.js, popup/popup.js
 */
(() => {
  "use strict";

  window.ZS = window.ZS || {};
  const NS = window.ZS;

  const PORT = 17613;

  // The five states the extension can be in. Anything that renders the bridge
  // must switch on these, not on raw booleans.
  const PHASE = {
    STOPPED: "stopped", // the user turned it off on purpose
    OFFLINE: "offline", // bridge not running / not started yet
    WAITING_STUDIO: "waiting-studio", // bridge up, no Studio process
    WAITING_PLACE: "waiting-place", // Studio open, no place/MCP tools
    READY: "ready", // tools available, agent can run
  };

  const TEXT = {
    stopped: {
      title: "ปิดการเชื่อมต่ออยู่",
      sub: `คลิกเพื่อเปิดใช้งานใหม่ (127.0.0.1:${PORT})`,
      bar: "<b>ปิดการเชื่อมต่ออยู่</b> · คลิกเพื่อเปิดใช้งาน",
      label: "เชื่อมต่อ Studio",
      dot: "off",
      tone: "warn",
    },
    offline: {
      title: "ยังไม่ได้เชื่อมต่อ",
      sub: `ต้องเปิด start.bat ก่อน (พอร์ต ${PORT})`,
      bar: "<b>ยังไม่ได้เชื่อมต่อ</b> · คลิกเพื่อเปิดระบบ",
      label: "เชื่อมต่อ Studio",
      dot: "off",
      tone: "warn",
    },
    "waiting-studio": {
      title: "รอเปิดโปรแกรม Roblox Studio",
      sub: "Bridge ออนไลน์แล้ว · ยังไม่พบโปรเซส Studio",
      bar: "<b>ระบบพร้อม</b> · รอเปิดโปรแกรม Studio",
      label: "รอเปิด Studio",
      dot: "warn",
      tone: "warn",
    },
    "waiting-place": {
      title: "รอเปิดแมพใน Roblox Studio",
      sub: "ตรวจพบ Studio แต่ยังไม่พบแมพ/คำสั่ง",
      bar: "<b>ระบบพร้อม</b> · รอเปิดแมพใน Studio",
      label: "รอเปิดแมพ Studio",
      dot: "warn",
      tone: "warn",
    },
    ready: {
      title: "Roblox Studio พร้อมทำงาน",
      sub: "เชื่อมต่อ Studio สำเร็จ",
      bar: "<b>Studio พร้อมทำงาน</b>",
      label: "เริ่มทำงาน",
      dot: "on",
      tone: "standby",
    },
  };

  // ── transport ───────────────────────────────────────────────────────────
  // Content scripts expose ZS.bg(); the popup has no tools.js, so fall back to
  // a promise wrapper around chrome.runtime.sendMessage.
  function transport() {
    if (typeof NS.bg === "function") return NS.bg;
    return (msg) =>
      new Promise((resolve) => {
        try {
          chrome.runtime.sendMessage(msg, (resp) => {
            const err = chrome.runtime.lastError;
            if (err) {
              // Keep the "extension was reloaded" signal the modal/popup rely on.
              const stale = /context invalidated|Receiving end does not exist|message port closed/i.test(err.message || "");
              resolve({ ok: false, kind: stale ? "stale-extension" : "disconnected", error: err.message });
            } else {
              resolve(resp || { ok: false, error: "no response from background" });
            }
          });
        } catch (e) {
          resolve({ ok: false, error: String((e && e.message) || e) });
        }
      });
  }

  async function send(msg) {
    try {
      const r = await transport()(msg);
      return r || { ok: false, error: "no response from background" };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  // The native messaging host is only registered by start.bat / register.py.
  // Chrome reports that as an English error that tells the user nothing about
  // the fix, so translate it once here instead of in every caller.
  const NATIVE_MISSING_RE = /native messaging host not found|specified native messaging host.*(not found|forbidden)|host is not registered/i;
  const NATIVE_TIMEOUT_RE = /timed? ?out|not respond|\u0e2b\u0e21\u0e14\u0e40\u0e27\u0e25\u0e32/i;

  function friendlyError(err, fallback) {
    const text = String(err || "");
    if (!text) return fallback;
    if (NATIVE_MISSING_RE.test(text)) {
      return "\u0e22\u0e31\u0e07\u0e44\u0e21\u0e48\u0e44\u0e14\u0e49\u0e25\u0e07\u0e17\u0e30\u0e40\u0e1a\u0e35\u0e22\u0e19 Native Host \u00b7 \u0e40\u0e1b\u0e34\u0e14 start.bat \u0e43\u0e19\u0e42\u0e1f\u0e25\u0e40\u0e14\u0e2d\u0e23\u0e4c\u0e42\u0e1b\u0e23\u0e40\u0e08\u0e01\u0e15\u0e4c\u0e01\u0e48\u0e2d\u0e19 \u0e41\u0e25\u0e49\u0e27\u0e25\u0e2d\u0e07\u0e2d\u0e35\u0e01\u0e04\u0e23\u0e31\u0e49\u0e07";
    }
    if (NATIVE_TIMEOUT_RE.test(text)) {
      return "Native Host \u0e44\u0e21\u0e48\u0e15\u0e2d\u0e1a\u0e2a\u0e19\u0e2d\u0e07 (\u0e2b\u0e21\u0e14\u0e40\u0e27\u0e25\u0e32) \u00b7 \u0e25\u0e2d\u0e07\u0e43\u0e2b\u0e21\u0e48\u0e2b\u0e23\u0e37\u0e2d\u0e40\u0e1b\u0e34\u0e14 start.bat";
    }
    return text;
  }

  // ── read ────────────────────────────────────────────────────────────────
  function derive(status) {
    const s = status || {};
    const online = s.connected === true;
    const stopped = s.stopped === true;
    const tools = Number(s.tools) || 0;
    const studioProc = s.studioProc === true || s.studioApp === true;
    const studioReady = online && (s.studio === true || tools > 0);

    const phase = !online
      ? (stopped ? PHASE.STOPPED : PHASE.OFFLINE)
      : (studioReady ? PHASE.READY : (studioProc ? PHASE.WAITING_PLACE : PHASE.WAITING_STUDIO));

    const words = TEXT[phase];
    return {
      phase,
      online,
      stopped,
      tools,
      studioProc,
      ready: phase === PHASE.READY,
      // The bar button starts the agent only when Studio is ready; otherwise it
      // opens the connect flow.
      action: phase === PHASE.READY ? "start" : "connect",
      title: words.title,
      sub: words.sub,
      bar: words.bar,
      label: words.label,
      dot: words.dot,
      tone: words.tone,
      servers: Array.isArray(s.servers) ? s.servers : [],
      raw: s,
    };
  }

  function isReady(status) {
    return derive(status).ready;
  }

  async function readStatus() {
    return derive(await send({ type: "status" }));
  }

  // ── write ───────────────────────────────────────────────────────────────
  /**
   * Start the local bridge. Resolves with a normalized result:
   * { ok, connected, error, needModal, pid }
   * `ok` = the bridge process came up; `connected` = the socket is live
   * (Studio may still be missing - that is NOT an error).
   */
  async function start() {
    const r = await send({ type: "native_start" });
    const ok = !!(r && r.ok === true);
    const nativeMissing = !ok && NATIVE_MISSING_RE.test(String((r && r.error) || ""));
    return {
      ok,
      connected: !!(r && r.connected),
      error: ok ? null : friendlyError(r && r.error, "ระบบไม่ตอบสนอง"),
      // Without a native host the only way in is the connect modal / start.bat.
      needModal: !!(r && r.needModal) || nativeMissing,
      nativeMissing,
      pid: (r && r.pid) || null,
      raw: r,
    };
  }

  /**
   * Turn the bridge OFF. Only reports success when it is really off:
   * a reply that still says `running: true` is a failure, not a success.
   *
   * Closing Studio follows docs/RULES.md 1.4: the native host closes only a
   * Studio THIS install launched, so a plain stop can never throw away the
   * user's own open place. Force-killing every Studio is an explicit emergency
   * action (`opts.killAll`), not part of stopping the bridge.
   */
  async function stop(opts = {}) {
    const r = opts.killAll
      ? await send({ type: "kill_all", kill_bridge: true })
      : await send({ type: "native_stop" });
    const running = !!(r && r.running === true);
    const ok = !!r && r.ok !== false && !running;
    return {
      ok,
      running,
      error: ok ? null : friendlyError(r && r.error, "ปิดระบบไม่สำเร็จ"),
      message: (r && r.message) || null,
      raw: r,
    };
  }

  /**
   * Restart the running bridge's MCP servers (popup "รีสตาร์ต").
   * A restart cannot work while the bridge is down, so a disconnected reply is
   * a FAILURE - the old popup showed "รีสตาร์ตเสร็จสิ้น" even when nothing ran.
   * Returns { ok, error, before, after, derived, raw }.
   */
  async function restart() {
    const before = derive(await send({ type: "status" }));
    const r = await send({ type: "restart_mcp" });
    const disconnected = !r || r.kind === "disconnected";
    const ok = !!r && r.ok === true && !disconnected;
    const after = derive(await send({ type: "status" }));
    return {
      ok,
      error: ok
        ? null
        : disconnected
        ? "ยังไม่ได้เชื่อมต่อระบบ · กดเปิดการเชื่อมต่อก่อนรีสตาร์ต"
        : friendlyError(r && r.error, "รีสตาร์ตไม่สำเร็จ"),
      before: before.phase,
      after: after.phase,
      derived: after,
      raw: r,
    };
  }

  /** Re-arm and reconnect; used by the action bar start flow. */
  async function reconnect() {
    const r = await send({ type: "reconnect" });
    return { ok: !!(r && r.connected), raw: r, derived: derive(r) };
  }

  /**
   * Poll the bridge until Studio is ready (or the budget runs out).
   * One implementation for the connect modal and the popup progress bar.
   * Resolves: { ok, ready?, timedOut?, cancelled?, status, derived }
   */
  function waitForReady(opts = {}) {
    const every = Number(opts.every) || 1000;
    const timeoutMs = Number(opts.timeoutMs) || 25000;
    const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : () => {};
    const isCancelled = typeof opts.isCancelled === "function" ? opts.isCancelled : () => false;

    return new Promise((resolve) => {
      let elapsed = 0;
      let busy = false;
      let done = false;
      let timer = null;

      const finish = (res) => {
        if (done) return;
        done = true;
        clearInterval(timer);
        resolve(res);
      };

      const tick = async () => {
        if (done || busy) return;
        if (isCancelled()) return finish({ ok: false, cancelled: true });
        busy = true;
        try {
          const raw = await send({ type: "status" });
          const d = derive(raw);
          elapsed += every;
          try {
            onProgress(d, elapsed);
          } catch {}
          if (d.ready) return finish({ ok: true, ready: true, status: raw, derived: d });
          if (elapsed >= timeoutMs) return finish({ ok: false, timedOut: true, status: raw, derived: d });
        } finally {
          busy = false;
        }
      };

      timer = setInterval(tick, every);
      tick();
    });
  }

  const api = {
    PORT,
    PHASE,
    TEXT,
    derive,
    isReady,
    send,
    readStatus,
    start,
    stop,
    restart,
    reconnect,
    waitForReady,
    friendlyError,
  };
  api.NATIVE_MISSING_RE = NATIVE_MISSING_RE;

  NS.bridgeState = api;
  window.ZSBridgeState = api;
})();
