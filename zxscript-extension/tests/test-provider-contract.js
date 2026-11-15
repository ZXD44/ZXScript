// Provider contract test (run: node test-provider-contract.js). Not shipped.
//
// Why this exists: core/*.js only ever talks to a provider through
// window.ZSProvider, and it calls those members by name. Nothing checked that a
// provider actually exports them, so a provider could drift from the core
// contract and fail only at runtime - in the middle of an agent turn, on the
// one site the user opened. This file evaluates each provider against a stub
// DOM (same approach as test-chatgpt.js, no npm dependencies) and asserts the
// contract per site.
const fs = require("fs");
const path = require("path");

// ── Stub DOM ────────────────────────────────────────────────────────────────
function makeStub() {
  const noop = () => {};
  const classList = { contains: () => false, add: noop, remove: noop, toggle: noop };
  const mkEl = (tag) => ({
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    style: {},
    dataset: {},
    childNodes: [],
    classList: { ...classList },
    children: [],
    innerHTML: "",
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    appendChild: noop,
    insertBefore: noop,
    removeChild: noop,
    remove: noop,
    setAttribute: noop,
    removeAttribute: noop,
    getAttribute: () => null,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    matches: () => false,
    focus: noop,
    click: noop,
    scrollIntoView: noop,
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 }),
  });
  const document = {
    nodeType: 9,
    hidden: false,
    hasFocus: () => true,
    createElement: mkEl,
    createTextNode: (v) => ({ nodeType: 3, nodeValue: v, childNodes: [] }),
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    documentElement: mkEl("html"),
    head: mkEl("head"),
    body: mkEl("body"),
    title: "",
  };
  const window = {
    location: { pathname: "/", href: "https://chatgpt.com/", hostname: "chatgpt.com", origin: "https://chatgpt.com" },
    innerWidth: 1280,
    innerHeight: 900,
    devicePixelRatio: 1,
    document,
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: noop,
    getComputedStyle: () => ({}),
    setInterval: () => 0,
    clearInterval: noop,
    setTimeout: (fn) => (typeof fn === "function" ? 0 : 0),
    clearTimeout: noop,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: class { observe() {} disconnect() {} },
    CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
    Event: class { constructor(t) { this.type = t; } },
    navigator: { userAgent: "node-test", clipboard: { writeText: async () => {} } },
    performance: { now: () => Date.now() },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    chrome: undefined,
  };
  window.window = window;
  window.globalThis = window;
  return window;
}

// Every member core/*.js reaches for on the provider. Split in two so a report
// stays useful: MUST is the set the core calls on every turn (a missing member
// throws mid-turn), GUARDED is read behind an `if (P.x)` so absent is legal.
const MUST = [
  "id",
  "displayName",
  "init",
  "typeAndSend",
  "isGenerating",
  "getEditor",
  "setInputLock",
  "conversationKey",
  "itemText",
  "isAssistantItem",
  "allItems",
  "lastAssistant",
  "assistantCount",
  "streamLen",
  "classifyText",
];
const GUARDED = [
  "editorText",
  "setEditorText",
  "isUserItem",
  "lastAssistantId",
  "itemKey",
  "chatIsEmpty",
  "stopGeneration",
  "findContinueBtn",
  "clickContinueBtn",
  "clickRegenerateBtn",
  "ensureComposerReady",
  "enforceComposer",
  "openNewChat",
  "isBusyNow",
  "isHardGenerating",
  "turnHalted",
  "replyUnsettled",
  "unstableWarning",
  "modeWarning",
  "captchaPresent",
  "overlayBlocking",
  "thinkingSel",
  "chipAtItemLevel",
  "chipTrailRef",
  "chipAnchor",
  "chipAppend",
  "findToolBlockSpot",
  "isTooLongMsg",
  "isFreshChat",
  "isComparisonTurn",
  "resolveComparison",
  "readAssistant",
  "snapshot",
  "promptExtra",
  "resendSystemEvery",
  "supportsVision",
  "reliableCounts",
  "timings",
  "scanError",
  "installSendHooks",
];

function loadProvider(file) {
  const src = fs.readFileSync(path.join(__dirname, "..", "providers", file), "utf8");
  const win = makeStub();
  const factory = new Function(
    "window",
    "document",
    "location",
    "navigator",
    "chrome",
    "getComputedStyle",
    "MutationObserver",
    "ResizeObserver",
    "CustomEvent",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "localStorage",
    "performance",
    "matchMedia",
    src + "\n; return typeof ZSProvider !== 'undefined' ? ZSProvider : window.ZSProvider;"
  );
  const P = factory(
    win,
    win.document,
    win.location,
    win.navigator,
    undefined,
    win.getComputedStyle,
    win.MutationObserver,
    win.ResizeObserver,
    win.CustomEvent,
    win.requestAnimationFrame,
    win.cancelAnimationFrame,
    win.localStorage,
    win.performance,
    win.matchMedia
  );
  return P;
}

let failures = 0;
const ok = (name, cond, detail) => {
  console.log((cond ? "PASS" : "FAIL") + "  " + name + (cond || !detail ? "" : "  -> " + detail));
  if (!cond) failures++;
};

for (const file of ["deepseek.js", "chatgpt.js", "claude.js"]) {
  let P;
  try {
    P = loadProvider(file);
  } catch (err) {
    ok(file + " loads against a bare DOM", false, (err && err.message) || String(err));
    continue;
  }
  ok(file + " exports a provider", P && typeof P === "object", "got " + typeof P);
  if (!P) continue;

  const missingMust = MUST.filter((m) => P[m] === undefined || P[m] === null);
  ok(file + " implements the core contract (" + MUST.length + " members)", !missingMust.length, "missing: " + missingMust.join(", "));

  // Presence is not enough: a string where the core calls a function throws
  // just as hard as undefined.
  const wrong = MUST.filter((m) =>
    m === "id" || m === "displayName" ? typeof P[m] !== "string" : typeof P[m] !== "function"
  );
  ok(file + " contract members have the right type", !wrong.length, "wrong type: " + wrong.join(", "));

  const missingGuarded = GUARDED.filter((m) => P[m] === undefined);
  if (missingGuarded.length) console.log("info  " + file + " omits guarded members: " + missingGuarded.join(", "));
}

console.log(failures ? "\n" + failures + " contract check(s) FAILED" : "\nAll provider contract checks passed");
process.exit(failures ? 1 : 0);
