// Node harness for the agent start/stop cycle.
// Run: node zxscript-extension/tests/test-agent-loop.js
// Not shipped. Loads the REAL core/constants.js + core/agent.js with a stubbed
// provider, UI and chrome API, then drives startSession() / stopLoop() /
// agentLoop() exactly the way the action bar does, so "เริ่มทำงาน" vs
// "หยุดระหว่าง AI กำลังรัน" is exercised without a browser or Roblox Studio.
"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const CORE = path.join(__dirname, "..", "core");

let failures = 0;
function ok(name, cond, extra) {
  if (!cond) failures++;
  console.log((cond ? "PASS" : "FAIL") + "  " + name + (!cond && extra ? "  <<< " + extra : ""));
}

function createAgent() {
  const calls = { bg: [], toasts: [], banners: [], done: [], sound: [], lock: [], cover: [], stopGen: 0 };

  const el = () => ({
    id: "",
    dataset: {},
    style: {},
    textContent: "",
    innerHTML: "",
    hidden: false,
    disabled: false,
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild() {},
    remove() {},
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 }; },
  });

  const documentStub = {
    hidden: false,
    visibilityState: "visible",
    documentElement: el(),
    body: el(),
    getElementById() { return null; },
    createElement() { return el(); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    dispatchEvent() {},
  };

  const store = {};
  const chromeStub = {
    runtime: {
      lastError: undefined,
      getManifest: () => ({ version: "0.0.4" }),
      getURL: (p) => p,
      sendMessage: (m, cb) => { if (cb) cb({ ok: true }); },
    },
    storage: {
      local: {
        get: (k, cb) => { if (typeof k === "string") cb({ [k]: store[k] }); else cb({}); },
        set: (o, cb) => { Object.assign(store, o); if (cb) cb(); },
      },
    },
  };

  const provider = {
    id: "test",
    displayName: "Test AI",
    supportsVision: true,
    resendSystemEvery: 6,
    chatIsEmpty: () => false,
    lastAssistant: () => null,
    lastAssistantId: () => 0,
    conversationKey: () => "conv-1",
    allItems: () => [],
    isAssistantItem: () => true,
    isUserItem: () => false,
    classifyText: () => "",
    itemText: () => "",
    itemKey: () => 0,
    assistantCount: () => 1,
    streamLen: () => 120,
    stopGeneration: () => { calls.stopGen++; },
    isGenerating: () => false,
    isHardGenerating: () => false,
    isFreshChat: () => true,
    setInputLock: (v) => calls.lock.push(v),
    ensureComposerReady: async () => ({ ready: true }),
    snapshot: () => ({}),
    turnHalted: () => false,
  };

  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    chrome: chromeStub,
    document: documentStub,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    JSON,
    Math,
    Date,
  };

  const ui = {
    setStarted: () => {},
    setStarting: () => {},
    setStartingProgress: () => {},
    inputCover: (on) => calls.cover.push(on),
    setHudStatus: () => {},
    showStop: () => {},
    toast: (t) => calls.toasts.push(t),
    banner: (...a) => calls.banners.push(a),
    clearBanner: () => {},
    updateStartGate: () => {},
    renderBar: () => {},
    getCustomPrompt: () => "",
  };

  sandbox.window = {
    ZS: {
      ui,
      decorate: { toolBox: () => {}, sweep: () => {} },
      ensureTools: async () => sandbox.window.ZS.A.toolList,
      submitAndGetBase: async () => 1,
      waitForResponse: async () => ({ kind: "text" }),
      waitVisible: async () => true,
      notifyTurnComplete: (m) => calls.done.push(m),
      ZSSound: { play: (k) => calls.sound.push(k) },
      playChime: () => {},
      buildSystemPrompt: () => "SYS",
      toolCategory: () => "misc",
      FEEDBACK: { parseError: () => "e", multiTool: () => "m", truncated: "t" },
      runTool: async () => "ok",
      argSummary: () => "",
      callBody: () => "",
      outSummary: () => "",
      feedbackIsError: () => false,
      domHasZsSignal: () => true,
      toolsReminder: () => "",
      memoryNudge: () => "",
      SYS_MARKER: "[ZS-SYS]",
      RESEND_MARKER: "[ZS-RESEND]",
      bg: (msg) => {
        calls.bg.push(msg);
        return Promise.resolve({ ok: true, connected: true, studio: true, tools: 1 });
      },
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener: () => {},
    location: { pathname: "/" },
  };
  sandbox.window.ZSProvider = provider;
  sandbox.window.ZS.getProvider = () => provider;

  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(CORE, "constants.js"), "utf8"), sandbox, { filename: "constants.js" });
  const A = sandbox.window.ZS.A;
  vm.runInContext(fs.readFileSync(path.join(CORE, "agent.js"), "utf8"), sandbox, { filename: "agent.js" });

  const killMsgs = () => calls.bg.filter((m) => m && m.type === "kill_all");
  const bgMsgs = (type) => calls.bg.filter((m) => m && m.type === type);
  return { ZS: sandbox.window.ZS, A, calls, provider, killMsgs, bgMsgs };
}

async function main() {
  // 1. Stop pressed while the AI is streaming and a tool is in flight.
  const h1 = createAgent();
  const A1 = h1.A;
  A1.running = true;
  A1.started = true;
  A1.toolRunning = true;
  A1.toolItem = { dataset: {} };
  A1.toolName = "execute_luau";
  let settled = -1;
  A1.toolSettle = () => { settled++; };

  await h1.ZS.stopLoop({});

  ok("stopLoop: aborts the provider stream", h1.calls.stopGen === 1, "stopGen=" + h1.calls.stopGen);
  ok("stopLoop: clears running and started", A1.running === false && A1.started === false);
  ok("stopLoop: sets the hard-stop flag so nothing auto-resumes", A1.userStopped === true);
  ok("stopLoop: releases the pending tool promise", settled === 0, "settled=" + settled);
  ok(
    "stopLoop: a normal stop never force-kills every Studio",
    h1.killMsgs().length === 0,
    JSON.stringify(h1.killMsgs())
  );
  ok(
    "stopLoop: a normal stop closes only the Studio this install opened",
    h1.bgMsgs("studio_close_owned").length === 1,
    JSON.stringify(h1.calls.bg)
  );

  // 2. Stop with killBridge (full shutdown).
  const h2 = createAgent();
  h2.A.running = true;
  h2.A.started = true;
  await h2.ZS.stopLoop({ killBridge: true });
  ok(
    "stopLoop: killBridge stops the bridge through the ownership-aware path",
    h2.bgMsgs("native_stop").length === 1 && h2.killMsgs().length === 0,
    JSON.stringify(h2.calls.bg)
  );

  // 2b. The emergency force-kill is still available, but only explicitly.
  const h2b = createAgent();
  await h2b.ZS.stopLoop({ killAll: true, killBridge: true });
  ok(
    "stopLoop: killAll still force-kills every Studio",
    h2b.killMsgs().length === 1 && h2b.killMsgs()[0].kill_bridge === true,
    JSON.stringify(h2b.calls.bg)
  );

  // 3. Double stop must not double-kill.
  const h3 = createAgent();
  h3.A.running = true;
  h3.A.stopping = true;
  await h3.ZS.stopLoop({});
  ok("stopLoop: ignored while already stopping", h3.calls.bg.length === 0 && h3.calls.stopGen === 0, JSON.stringify(h3.calls.bg));

  // 4. Stop pressed during the bootstrap sequence.
  const h4 = createAgent();
  h4.A.starting = true;
  h4.A.startGen = 5;
  await h4.ZS.stopLoop({});
  ok("stopLoop: invalidates an in-flight bootstrap", h4.A.starting === false && h4.A.startGen > 5, "startGen=" + h4.A.startGen);

  // 5. Start again after a stop: the stop must not be sticky.
  const h5 = createAgent();
  h5.A.userStopped = true;
  h5.A.started = false;
  h5.A.toolList = [{ name: "execute_luau" }];
  h5.A.toolNames = new Set(["execute_luau"]);
  await h5.ZS.startSession();
  ok("startSession: re-arms after a stop", h5.A.userStopped === false);
  ok(
    "startSession: reaches the ready state",
    h5.A.started === true && h5.A.starting === false,
    JSON.stringify({ started: h5.A.started, starting: h5.A.starting, banners: h5.calls.banners })
  );

  // 6. Start pressed while a loop runs must not start a second session.
  const h6 = createAgent();
  h6.A.running = true;
  await h6.ZS.startSession();
  ok("startSession: ignored while a loop is running", h6.A.starting === false);

  // 7. Stopped mid-turn: no ghost "done" toast / chime.
  const h7 = createAgent();
  h7.A.userStopped = true;
  await h7.ZS.agentLoop(0);
  ok(
    "agentLoop: no completion toast when stopped mid-turn",
    h7.calls.done.length === 0 && h7.calls.sound.indexOf("done") === -1,
    JSON.stringify({ done: h7.calls.done, sound: h7.calls.sound })
  );
  ok("agentLoop: always clears the running flag", h7.A.running === false);

  // 8. Normal turn still announces completion.
  const h8 = createAgent();
  h8.A.userStopped = false;
  await h8.ZS.agentLoop(0);
  ok(
    "agentLoop: announces completion on a normal turn",
    h8.calls.done.length === 1 && h8.calls.sound.indexOf("done") !== -1,
    JSON.stringify({ done: h8.calls.done, sound: h8.calls.sound })
  );

  console.log(failures ? "\n" + failures + " check(s) failed" : "\nall agent-loop checks passed");
  process.exitCode = failures ? 1 : 0;
}

main().catch((e) => {
  console.error("harness crashed:", e);
  process.exitCode = 1;
});
