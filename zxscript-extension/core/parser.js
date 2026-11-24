// SPDX-License-Identifier: GPL-3.0-or-later
// core/parser.js - ZXScript command parser + DOM cleaner + 4-Tier Self-Healing JSON.
// eslint-disable-next-line no-unused-vars
const ZSParse = (() => {
  "use strict";

  const START_M = "###MCP_TOOL###";
  const END_M = "###END_MCP_TOOL###";
  const LUA_START_RE = /###\s*lua(?:\s*[:\-_ ]\s*(edit|client|server))?\s*(?:###|---)/i;
  const LUA_END_RE = /###\s*end[_\- ]?lua\s*###/i;
  const LUA_DEFAULT_DM = "Edit";
  const CMD_KEY_RE = /"(?:command|tool)"\s*:\s*"/;
  const DSML_RE = /<[\s\/]*[|｜][\s|｜]*DSML[\s|｜]*[|｜]/i;
  const FENCE_OPEN_RE = /^\x60{3}(?:json|luau|lua)?\s*/i;
  const FENCE_CLOSE_RE = /\x60{3}\s*$/;
  const FENCE_ANY_RE = /\x60{3}/g;
  const MAX_SALVAGE_CLOSERS = 2;

  const dmName = (m) => (m ? m[0].toUpperCase() + m.slice(1).toLowerCase() : LUA_DEFAULT_DM);

  function normalizeSpaces(str) {
    if (!str) return "";
    return String(str).replace(/[\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000\ufeff]/g, " ");
  }

  function stripLeadingArtifacts(raw) {
    if (!raw) return "";
    let t = normalizeSpaces(raw).trim();
    t = t.replace(FENCE_OPEN_RE, "").replace(FENCE_CLOSE_RE, "").trim();
    const firstBrace = t.indexOf("{");
    if (firstBrace > 0) {
      const prefix = t.slice(0, firstBrace).trim();
      if (!prefix.includes('"') && !prefix.includes("'") && prefix.length <= 48) {
        t = t.slice(firstBrace);
      }
    }
    return t;
  }

  function extractCleanCodeBlockText(el) {
    if (!el) return "";
    let text = "";
    try {
      const codeEl = typeof el.querySelector === "function"
        ? el.querySelector("code, .cm-content, .view-lines")
        : null;
      if (codeEl && codeEl.classList && codeEl.classList.contains("view-lines")) {
        const lines = Array.from(codeEl.querySelectorAll(".view-line"));
        lines.sort((a, b) => (parseFloat(a.style.top) || 0) - (parseFloat(b.style.top) || 0));
        text = lines.map((l) => l.textContent || "").join("\n");
      } else if (typeof el.cloneNode === "function") {
        const clone = (codeEl || el).cloneNode(true);
        clone.querySelectorAll(
          "button, .code-header, [class*='header'], [class*='copy'], [class*='download'], [data-testid*='copy']"
        ).forEach((n) => n.remove());
        const cmFull = clone.getAttribute && clone.getAttribute("data-zs-cm-text");
        text = cmFull || clone.textContent || "";
      } else {
        text = el.textContent || "";
      }
    } catch {
      text = el.textContent || "";
    }
    return normalizeSpaces(text).trim();
  }

  function findLuaStart(text, from = 0) {
    const m = LUA_START_RE.exec(text.slice(from));
    return m ? { pos: from + m.index, len: m[0].length, dm: dmName(m[1]) } : { pos: -1, len: 0, dm: LUA_DEFAULT_DM };
  }

  function findLuaEnd(text, from = 0) {
    const m = LUA_END_RE.exec(text.slice(from));
    return m ? from + m.index : -1;
  }

  function stripCodeChrome(code) {
    return normalizeSpaces(code).replace(/^(?:json|luau|lua|copy)\s+/i, "");
  }

  function matchBrace(text, start) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === "{") depth++;
      else if (c === "}") { if (--depth === 0) return i; }
    }
    return -1;
  }

  function escapeControlCharsInStrings(raw) {
    let out = "", inStr = false, esc = false;
    for (const c of raw) {
      if (inStr) {
        if (esc) { esc = false; out += c; continue; }
        if (c === "\\") { esc = true; out += c; continue; }
        if (c === '"') { inStr = false; out += c; continue; }
        if (c === "\t") { out += "\\t"; continue; }
        if (c === "\n") { out += "\\n"; continue; }
        if (c === "\r") { out += "\\r"; continue; }
        if (c === "\f") { out += "\\f"; continue; }
        if (c === "\b") { out += "\\b"; continue; }
        out += c;
        continue;
      }
      if (c === '"') inStr = true;
      out += c;
    }
    return out;
  }

  function recoverFieldLevelCommand(raw) {
    const actMatch = raw.match(/["'](?:command|tool|action)["']\s*:\s*["']([a-zA-Z0-9_.-]+)["']/i);
    if (!actMatch) return null;
    const action = actMatch[1].trim();
    const params = {};

    const strFields = ["path", "target_file", "target", "query", "datamodel_type", "script_path", "name", "class_name", "parent"];
    const q = "[\x22\x27]";
    for (const f of strFields) {
      const re = new RegExp(q + f + q + "\\s*:\\s*" + q + "([^\x22\x27\\r\\n]+)" + q, "i");
      const m = raw.match(re);
      if (m) params[f] = m[1];
    }

    const codePos = raw.search(/["'](?:code|content|source|command)["']\s*:\s*["']/i);
    if (codePos !== -1 && action === "execute_luau") {
      const keyMatch = raw.slice(codePos).match(/["'](code|source)["']\s*:\s*"/i);
      if (keyMatch) {
        const valStart = codePos + keyMatch[0].length;
        const valEnd = Math.max(raw.lastIndexOf('"}}'), raw.lastIndexOf('"}'));
        if (valEnd > valStart) {
          params.code = raw.slice(valStart, valEnd).replace(/\\n/g, "\n").replace(/\\"/g, '"').trim();
        }
      }
    }

    if (Object.keys(params).length > 0 || /^(list_commands|get_studio_info|get_place_info|ping)$/i.test(action)) {
      return { command: action, params };
    }
    return null;
  }

  // 4-Tier Self-Healing JSON Parser
  function safeJsonParse(str) {
    if (!str) return null;
    const cleaned = stripLeadingArtifacts(str);
    // Tier 1: Strict native JSON.parse
    try { return JSON.parse(cleaned); } catch {}

    // Tier 2: Missing outer braces & trailing commas
    let target = cleaned;
    if (!target.startsWith("{") && target.endsWith("}")) target = "{" + target;
    if (target.startsWith("{") && !target.endsWith("}")) target = target + "}";
    target = target.replace(/,\s*([}\]])/g, "$1");
    try { return JSON.parse(target); } catch {}

    // Tier 3: String-aware control char escape + unescaped Windows backslashes
    try {
      return JSON.parse(escapeControlCharsInStrings(target));
    } catch {}
    try {
      const fixedSlash = target.replace(/(?<!\\)\\(?!["\\/bfnrtu])/g, "\\\\");
      return JSON.parse(escapeControlCharsInStrings(fixedSlash));
    } catch {}

    // Tier 4: Field-level regex recovery
    return recoverFieldLevelCommand(cleaned);
  }

  function normalizeCall(o) {
    if (!o || typeof o !== "object") return null;
    const name = o.command != null ? o.command : (o.tool != null ? o.tool : (o.action != null ? o.action : o.name));
    let args = o.params != null ? o.params : (o.arguments != null ? o.arguments : o.args);
    if (typeof name !== "string" || !name.trim()) return null;
    if (!args || typeof args !== "object") args = {};
    return { tool: name.trim(), arguments: args };
  }

  function extractJson(raw) {
    if (!raw) return null;
    const t = stripLeadingArtifacts(raw);
    const s = t.indexOf("{");
    if (s === -1) return null;
    const e = matchBrace(t, s);
    const slice = e !== -1 ? t.slice(s, e + 1) : t.slice(s);
    return safeJsonParse(slice);
  }

  function extractToolAnywhere(text) {
    const normalized = normalizeSpaces(text);
    for (const key of ['"command"', '"tool"']) {
      let pos = 0;
      while (true) {
        const s = normalized.indexOf(key, pos);
        if (s === -1) break;
        const start = normalized.lastIndexOf("{", s);
        if (start === -1) { pos = s + 1; continue; }
        const end = matchBrace(normalized, start);
        if (end === -1) { pos = s + 1; continue; }
        const call = normalizeCall(safeJsonParse(normalized.slice(start, end + 1)));
        if (call) return call;
        pos = s + 1;
      }
    }
    return null;
  }

  function hasToolSignature(r) {
    if (!r) return false;
    return r.includes(START_M) || r.includes("MCP_TOOL") || LUA_START_RE.test(r) || CMD_KEY_RE.test(r);
  }

  function isTruncatedJson(raw) {
    if (!raw) return false;
    const cleaned = normalizeSpaces(raw);
    for (const key of ['"command"', '"tool"']) {
      const k = cleaned.lastIndexOf(key);
      if (k !== -1) {
        const open = cleaned.lastIndexOf("{", k);
        if (open !== -1 && matchBrace(cleaned, open) === -1) return true;
      }
    }
    const fences = cleaned.match(FENCE_ANY_RE);
    if (fences && fences.length % 2 === 1 && CMD_KEY_RE.test(cleaned)) return true;
    return false;
  }

  function hasOpenToolBlock(r) {
    if (!r) return false;
    const { pos: ls, len } = findLuaStart(r);
    if (ls !== -1 && findLuaEnd(r, ls + len) === -1) return true;
    const sm = r.indexOf(START_M);
    if (sm !== -1) {
      const low = r.toLowerCase();
      if (low.indexOf("###end_mcp_tool###", sm) === -1 && low.indexOf("###end-mcp_tool###", sm) === -1) return true;
    }
    return isTruncatedJson(r);
  }

  function cleanLuaCall(call) {
    if (!call || call.tool !== "execute_luau") return call;
    const code = call.arguments && call.arguments.code;
    if (typeof code !== "string") return call;
    const s = findLuaStart(code);
    if (s.pos === -1) return call;
    const e = findLuaEnd(code, s.pos + s.len);
    call.arguments.code = stripCodeChrome(code.slice(s.pos + s.len, e === -1 ? code.length : e).trim());
    if (!call.arguments.datamodel_type) call.arguments.datamodel_type = s.dm;
    return call;
  }

  function parseToolCalls(r) {
    if (!r) return [];
    const text = normalizeSpaces(r);
    const rLow = text.toLowerCase();
    const findEndM = (from) => {
      const a = rLow.indexOf("###end_mcp_tool###", from);
      const b = rLow.indexOf("###end-mcp_tool###", from);
      if (a === -1 && b === -1) return -1;
      if (a === -1) return b;
      if (b === -1) return a;
      return Math.min(a, b);
    };
    const out = [];
    let from = 0;
    while (true) {
      const sm = text.indexOf(START_M, from);
      if (sm === -1) break;
      const em = findEndM(sm);
      if (em === -1) break;
      const body = text.slice(sm + START_M.length, em);
      const { pos: ls, len: luaLen, dm } = findLuaStart(body);
      const le = findLuaEnd(body, ls === -1 ? 0 : ls + luaLen);
      if (ls !== -1 && le !== -1 && le > ls) {
        out.push({ tool: "execute_luau", arguments: { code: stripCodeChrome(body.slice(ls + luaLen, le).trim()), datamodel_type: dm } });
        from = em + END_M.length;
        continue;
      }
      for (const sub of body.split(START_M)) {
        const cleaned = sub.trim().replace(/^(?:json|JSON|Copy|copy)\s*/i, "").trim();
        if (!cleaned) continue;
        const p = normalizeCall(extractJson(cleaned));
        if (p) out.push(p);
      }
      from = em + END_M.length;
    }
    if (out.length === 0) {
      const f = extractToolAnywhere(text);
      if (f) out.push(f);
    }
    if (out.length === 0) {
      const { pos: ls, len: luaLen, dm } = findLuaStart(text);
      const le = findLuaEnd(text, ls === -1 ? 0 : ls + luaLen);
      if (ls !== -1 && le !== -1 && le > ls) {
        out.push({ tool: "execute_luau", arguments: { code: stripCodeChrome(text.slice(ls + luaLen, le).trim()), datamodel_type: dm } });
      }
    }
    return out.map(cleanLuaCall);
  }

  function salvageCutOff(text) {
    if (!text) return null;
    const normalized = normalizeSpaces(text);
    for (const key of ['"command"', '"tool"']) {
      const k = normalized.indexOf(key);
      if (k === -1) continue;
      const start = normalized.lastIndexOf("{", k);
      if (start === -1) continue;
      if (matchBrace(normalized, start) !== -1) continue;
      const stack = [];
      let inStr = false, esc = false;
      for (let i = start; i < normalized.length; i++) {
        const c = normalized[i];
        if (inStr) {
          if (esc) esc = false;
          else if (c === "\\") esc = true;
          else if (c === '"') inStr = false;
        } else if (c === '"') inStr = true;
        else if (c === "{") stack.push("}");
        else if (c === "[") stack.push("]");
        else if (c === "}" || c === "]") {
          if (stack.pop() !== c) return null;
        }
      }
      if (inStr) return null;
      if (!stack.length || stack.length > MAX_SALVAGE_CLOSERS) return null;
      const body = normalized.slice(start).trimEnd();
      if (!/["}\]0-9]$|(?:true|false|null)$/.test(body)) return null;
      const call = normalizeCall(safeJsonParse(body + stack.reverse().join("")));
      if (call) return cleanLuaCall(call);
      return null;
    }
    return null;
  }

  function toolNameFromText(txt) {
    const m = String(txt || "").match(/"(?:command|tool)"\s*:\s*"([^"]*)/);
    if (m && m[1].trim()) return m[1].trim();
    if (String(txt || "").includes("execute_luau") || LUA_START_RE.test(String(txt || ""))) return "execute_luau";
    return "command";
  }

  function isInjectedFeedback(txt) {
    return /^\s*(?:Output of '|ผลลัพธ์ของ '|ERROR\b|\[?ข้อผิดพลาด|\(System note:|\(หมายเหตุระบบ:|⟦ZS-RES⟧)/.test(String(txt || ""));
  }

  function hasCommandShape(txt) {
    const t = String(txt || "");
    return t.includes(START_M) || LUA_START_RE.test(t) || DSML_RE.test(t) || CMD_KEY_RE.test(t);
  }

  function buildCommandSignature(calls) {
    if (!calls || !calls.length) return "";
    return calls.map((c) => `${c.tool || c.action || ""}::${JSON.stringify(c.arguments || c.params || {})}`).join("||");
  }

  function isRefusalResponse(raw) {
    if (!raw) return false;
    return /(?:ไม่สามารถ|ไม่มีสิทธิ์|ไม่มีการเข้าถึง|ไม่มี extension|แสร้งทำ|cannot access|cannot connect|don't have access|do not have access|unable to|as an ai|safety policy|นโยบาย)/i.test(String(raw));
  }

  const parseObj = {
    START_M, END_M, LUA_START_RE, LUA_END_RE, CMD_KEY_RE, DSML_RE,
    normalizeSpaces, stripLeadingArtifacts, extractCleanCodeBlockText,
    findLuaStart, findLuaEnd, matchBrace, safeJsonParse, extractJson, normalizeCall,
    hasToolSignature, isTruncatedJson, hasOpenToolBlock, parseToolCalls, salvageCutOff,
    toolNameFromText, isInjectedFeedback, hasCommandShape, buildCommandSignature, isRefusalResponse,
  };
  if (typeof window !== "undefined") {
    window.ZSParse = parseObj;
    window.ZS = window.ZS || {};
    window.ZS.parser = parseObj;
  }
  return parseObj;
})();
if (typeof module !== "undefined" && module.exports) module.exports = ZSParse;
