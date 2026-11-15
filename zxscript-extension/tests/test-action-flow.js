// scripts/test_action_flow.js
const fs = require("fs");
const path = require("path");

const elements = {};
function createMockEl(id, tag = "div") {
  const el = {
    id: id || "",
    tagName: tag.toUpperCase(),
    dataset: {},
    classList: {
      _classes: new Set(),
      add: function(...c) { c.forEach(x => this._classes.add(x)); },
      remove: function(...c) { c.forEach(x => this._classes.delete(x)); },
      toggle: function(c, v) { if (v === undefined) v = !this._classes.has(c); if (v) this._classes.add(c); else this._classes.delete(c); },
      contains: function(c) { return this._classes.has(c); },
    },
    style: {},
    hidden: false,
    disabled: false,
    textContent: "",
    innerHTML: "",
    addEventListener: (evt, fn) => { el._listeners[evt] = fn; },
    dispatchEvent: () => {},
    closest: () => null,
    _listeners: {},
    contains: () => false,
    setAttribute: () => {},
    getAttribute: () => null,
    appendChild: () => {},
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 200, height: 40, bottom: 40, right: 200 }),
    querySelector: (sel) => (sel.startsWith("#") ? elements[sel.slice(1)] || null : null),
    querySelectorAll: (sel) => (sel.startsWith("#") && elements[sel.slice(1)] ? [elements[sel.slice(1)]] : []),
  };
  if (id) elements[id] = el;
  return el;
}

[
  "zs-root", "zs-bar", "zs-dot", "zs-brand", "zs-state", "zs-action",
  "zs-stop", "zs-discord", "zs-switch", "zs-support", "zs-switch-name", "zs-menu",
  "prompt-textarea", "chat-input"
].forEach(id => createMockEl(id));

global.window = {
  location: { pathname: "/" },
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => {},
  setInterval: setInterval,
  clearInterval: clearInterval,
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
};
global.location = global.window.location;
global.document = {
  hidden: false,
  visibilityState: "visible",
  documentElement: createMockEl("html"),
  body: createMockEl("body"),
  createElement: (tag) => createMockEl("", tag),
  getElementById: (id) => elements[id] || null,
  querySelector: (sel) => (sel.startsWith("#") ? elements[sel.slice(1)] || null : null),
  querySelectorAll: (sel) => (sel.startsWith("#") && elements[sel.slice(1)] ? [elements[sel.slice(1)]] : []),
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => {},
};

global.CustomEvent = class { constructor(t, d) { this.type = t; this.detail = d; } };
global.MutationObserver = class { observe() {} disconnect() {} };
global.getComputedStyle = () => ({});
global.requestAnimationFrame = (cb) => setTimeout(cb, 16);
global.chrome = {
  runtime: {
    onMessage: { addListener: () => {} },
    getManifest: () => ({ version: "0.0.4" }),
    sendMessage: (msg, cb) => {
      if (msg.type === "reconnect" || msg.type === "status") {
        cb({ connected: true, studio: true, tools: 34 });
      } else if (msg.type === "list_tools" || msg.type === "tools") {
        cb({ ok: true, tools: [{ name: "list_commands", server: "roblox" }] });
      } else {
        cb({});
      }
    },
  },
  storage: {
    local: {
      get: (keys, cb) => cb({}),
      set: (data, cb) => { if (cb) cb(); },
    },
  },
};

console.log("1. Testing script load sequence in manifest order...");
const extDir = path.join(__dirname, "..");

// Read the load order from manifest.json instead of a hardcoded copy: a copy
// silently stops guarding anything the moment a script is added (that is exactly
// how core/bridge-state.js slipped in and made ui-bar throw).
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.json"), "utf8"));
const deepseekBlock = (manifest.content_scripts || []).find(
  (c) => Array.isArray(c.matches) && c.matches.some((m) => m.includes("chat.deepseek.com"))
);
if (!deepseekBlock || !Array.isArray(deepseekBlock.js) || !deepseekBlock.js.length) {
  console.error("FAIL: manifest.json has no chat.deepseek.com content_script block");
  process.exit(1);
}
const files = deepseekBlock.js;
console.log(`   loading ${files.length} scripts from manifest.json`);
for (const f of files) {
  if (!fs.existsSync(path.join(extDir, f))) {
    console.error(`FAIL: manifest.json lists a missing file: ${f}`);
    process.exit(1);
  }
}

for (const f of files) {
  const code = fs.readFileSync(path.join(extDir, f), "utf8");
  try {
    eval(code);
  } catch (err) {
    console.error(`Failed executing ${f}:`, err);
    process.exit(1);
  }
}

console.log("2. Verifying ZSProvider registered on window:");
const P = window.ZS.getProvider();
if (!P || P.id !== "deepseek") {
  console.error("FAIL: ZSProvider not registered properly:", P);
  process.exit(1);
}
console.log("PASS: ZSProvider is:", P.displayName, `(id: ${P.id})`);

console.log("2b. Testing the status line and the stop button lifecycle:");
const U = window.ZS.ui;
const stateEl = elements["zs-state"];
const stopEl = elements["zs-stop"];
const actEl = elements["zs-action"];
const stateText = () => String(stateEl.innerHTML || "");
let lifecycleOk = true;
const chk = (label, cond) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + label);
  if (!cond) lifecycleOk = false;
};

U.setStatus({ connected: false, studio: false, tools: 0 });
U.setStarted(false);
chk("stopped: action button shown", actEl.style.display !== "none");
chk("stopped: stop button hidden", stopEl.hidden === true);
chk("stopped: status line hidden", stateEl.hidden === true);

U.setStarted(true);
chk("started without bridge: status line explains what is missing", /รอเปิดระบบเชื่อมต่อ/.test(stateText()));
chk("started: stop button visible", stopEl.hidden === false);
chk("started: stop button says หยุดทำงาน", stopEl.textContent === "หยุดทำงาน");

U.setStatus({ connected: true, studio: true, tools: 34 });
chk("connected: status line shows ready + tool count", /พร้อมรับคำสั่ง/.test(stateText()) && /34/.test(stateText()));

U.setHudStatus("กำลังเขียนโค้ด…");
chk("hud text replaces the default status", /กำลังเขียนโค้ด/.test(stateText()));

U.markStopping();
chk("stopping: button reads กำลังหยุด… and is disabled", stopEl.textContent === "กำลังหยุด…" && stopEl.disabled === true);

U.setStarting(true, 40, "กำลังเชื่อมต่อ Studio…");
chk("starting: stop stays reachable", stopEl.hidden === false);

U.setStarting(false);
U.setHudStatus("");
U.setStarted(false);
chk("after stop: action button is back", actEl.style.display !== "none");
chk("after stop: stop button hidden", stopEl.hidden === true);

U.setStarted(true);
chk("second start: stop label was reset (not stuck on กำลังหยุด…)", stopEl.textContent === "หยุดทำงาน" && stopEl.disabled === false);
U.setStarted(false);

if (!lifecycleOk) {
  console.error("FAIL: status line / stop button lifecycle");
  process.exit(1);
}

console.log("3. Testing startSession bootstrap call & typeAndSend invocation:");
let typeAndSendCalledWith = null;
P.typeAndSend = async (text, images) => {
  typeAndSendCalledWith = text;
  console.log("Mock typeAndSend called successfully! Prompt bytes:", text.length);
};

const actionBtn = elements["zs-action"];
if (!actionBtn._listeners["click"]) {
  console.error("FAIL: actionBtn has no click listener registered!");
  process.exit(1);
}

// Ensure HUMANIZE_SEND jitter is disabled for fast unit test
window.ZS.HUMANIZE_SEND = false;

window.ZS.diag = (k, v) => console.log("DIAG:", k, v);

(async () => {
  try {
    console.log("Simulating click on #zs-action button...");
    await actionBtn._listeners["click"]();
    console.log("Action button click handled!");
  } catch (err) {
    console.error("Error in actionBtn click:", err);
  }
})();

setTimeout(async () => {
  if (typeAndSendCalledWith && typeAndSendCalledWith.includes("⟦ZS-SYS⟧")) {
    console.log("PASS: Clicking #zs-action successfully called typeAndSend with system prompt!");
    console.log("Prompt preview:\n" + typeAndSendCalledWith.slice(0, 150) + "...\n");
    process.exit(0);
  } else {
    console.error("FAIL: typeAndSend was not called or missing system prompt!", typeAndSendCalledWith);
    process.exit(1);
  }
}, 3500);
