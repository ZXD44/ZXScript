// SPDX-License-Identifier: GPL-3.0-or-later
// core/provider-adapter.js - Unified DOM Adapter implementing full ZSProvider contract.
(() => {
  "use strict";

  const registry = (typeof window !== "undefined" && window.ZS && window.ZS.providerRegistry) || null;
  const def = registry
    ? registry.resolveProvider()
    : {
        id: "universal",
        displayName: "Universal AI",
        supportsVision: true,
        editorMode: "contenteditable",
        chipAtItemLevel: true,
        reliableCounts: true,
        promptExtra: "",
        resendSystemEvery: 0,
        freshPaths: ["/", "/new"],
        timings: { GEN_IDLE_MS: 1500, REASON_IDLE_MS: 12000, WARMUP_MS: 45000, REASON_NOREPLY_MS: 90000, STABLE_MS: 8000, RESPONSE_TIMEOUT_MS: 300000 },
        selectors: {
          userItem: '[data-message-author-role="user"], .user-message',
          assistantItem: '[data-message-author-role="assistant"], .assistant-message, .markdown, .prose',
          anyItem: '[data-message-author-role="user"], [data-message-author-role="assistant"], .markdown, .prose',
          reply: '.markdown, .prose',
          thinking: '[class*="thought"], [class*="thinking"]',
          editor: ['div[contenteditable="true"]', 'textarea'],
          composer: 'form, fieldset',
          sendBtn: ['button[type="submit"]'],
          stopBtn: ['button[aria-label*="Stop" i]'],
          newChatBtn: ['a[href="/new"]', 'a[href="/"]'],
          fileInput: 'input[type="file"]',
          codeWrap: 'pre:has(code), pre',
          errorSurfaces: '[role="alert"], [class*="error"]',
        },
      };

  const S = def.selectors;
  let _inputLocked = false;
  let _sendHooked = false;
  let _keySeq = 0;
  const _elKeys = typeof WeakMap !== "undefined" ? new WeakMap() : null;

  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const st = getComputedStyle(el);
    return st.display !== "none" && st.visibility !== "hidden" && st.opacity !== "0";
  };

  const queryFirst = (list, root = document) => {
    const arr = Array.isArray(list) ? list : [list];
    for (const sel of arr) {
      if (!sel) continue;
      try {
        const nodes = root.querySelectorAll(sel);
        for (const n of nodes) {
          if (isVisible(n)) return n;
        }
      } catch {}
    }
    return null;
  };

  const safeQueryAll = (sel, root = document) => {
    if (!sel) return [];
    try {
      return Array.from(root.querySelectorAll(sel));
    } catch {
      return [];
    }
  };

  const dedupeTopLevel = (els) => {
    const set = new Set(els);
    return els.filter((el) => {
      let p = el.parentElement;
      while (p) {
        if (set.has(p)) return false;
        p = p.parentElement;
      }
      return true;
    });
  };

  const readQwenNet = () => {
    if (!def.useQwenNet) return null;
    try {
      const node = document.getElementById("zs-qwen-net");
      if (!node || !node.textContent) return null;
      const data = JSON.parse(node.textContent);
      if (!data || typeof data.text !== "string") return null;
      if (data.t && Date.now() - data.t > 300000) return null;
      return data;
    } catch {
      return null;
    }
  };

  const syncChatgptCm = () => {
    if (!def.useChatgptCm) return;
    try {
      document.dispatchEvent(new CustomEvent("zs-cm-sync"));
    } catch {}
  };

  const extractText = (el) => {
    if (!el) return "";
    try {
      const clone = el.cloneNode(true);
      clone.querySelectorAll(".zs-chip, .zs-bar, .zs-injected, [data-zs-ui]").forEach((n) => n.remove());
      if (S.thinking) {
        try {
          clone.querySelectorAll(S.thinking).forEach((n) => n.remove());
        } catch {}
      }
      clone.querySelectorAll("[data-zs-cm-text]").forEach((n) => {
        const full = n.getAttribute("data-zs-cm-text");
        if (full) n.textContent = full;
      });
      return (clone.innerText || clone.textContent || "").trim();
    } catch {
      return (el.innerText || el.textContent || "").trim();
    }
  };

  const getEditor = () => queryFirst(S.editor);

  const editorText = () => {
    const ed = getEditor();
    if (!ed) return "";
    if (ed.tagName === "TEXTAREA" || ed.tagName === "INPUT") return String(ed.value || "");
    return String(ed.innerText || ed.textContent || "").replace(/\u200B/g, "");
  };

  const setEditorText = (text) => {
    const ed = getEditor();
    if (!ed) return false;
    const val = String(text == null ? "" : text);
    try {
      ed.focus();
      if (ed.tagName === "TEXTAREA" || ed.tagName === "INPUT") {
        const proto = ed.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter) setter.call(ed, val);
        else ed.value = val;
        ed.dispatchEvent(new Event("input", { bubbles: true }));
        ed.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }
      if (def.editorMode === "lexical") {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(ed);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand("delete", false, null);
        const dt = new DataTransfer();
        dt.setData("text/plain", val);
        ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
        if (!editorText().trim() && val) {
          document.execCommand("insertText", false, val);
        }
        ed.dispatchEvent(new InputEvent("input", { bubbles: true, data: val, inputType: "insertFromPaste" }));
        return true;
      }
      ed.innerHTML = "";
      const lines = val.split("\n");
      const frag = document.createDocumentFragment();
      lines.forEach((line) => {
        const p = document.createElement("p");
        if (line) p.textContent = line;
        else p.appendChild(document.createElement("br"));
        frag.appendChild(p);
      });
      ed.appendChild(frag);
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: val }));
      return true;
    } catch {
      return false;
    }
  };

  const setInputLock = (locked) => {
    _inputLocked = !!locked;
    const ed = getEditor();
    if (!ed) return;
    try {
      ed.style.pointerEvents = _inputLocked ? "none" : "";
      ed.style.opacity = _inputLocked ? "0.65" : "";
      if (ed.tagName === "TEXTAREA" || ed.tagName === "INPUT") ed.readOnly = _inputLocked;
      else ed.setAttribute("contenteditable", _inputLocked ? "false" : "true");
    } catch {}
  };

  const isUserItem = (el) => {
    if (!el || el.nodeType !== 1) return false;
    try {
      return el.matches(S.userItem);
    } catch {
      return false;
    }
  };

  const isAssistantItem = (el) => {
    if (!el || el.nodeType !== 1) return false;
    try {
      return el.matches(S.assistantItem) && !isUserItem(el);
    } catch {
      return false;
    }
  };

  const allItems = () => dedupeTopLevel(safeQueryAll(S.anyItem).filter((el) => isVisible(el)));
  const userItems = () => allItems().filter(isUserItem);
  const assistantItems = () => allItems().filter(isAssistantItem);
  const userCount = () => userItems().length;
  const assistantCount = () => assistantItems().length;
  const lastAssistant = () => {
    const list = assistantItems();
    return list.length ? list[list.length - 1] : null;
  };

  const itemKey = (el) => {
    if (!el) return "";
    const attr = el.getAttribute("data-message-id") || el.getAttribute("data-testid") || el.id;
    if (attr) return `${def.id}:${attr}`;
    if (_elKeys) {
      if (!_elKeys.has(el)) _elKeys.set(el, `${def.id}:el_${++_keySeq}`);
      return _elKeys.get(el);
    }
    return `${def.id}:idx_${allItems().indexOf(el)}`;
  };

  const lastAssistantId = () => {
    const el = lastAssistant();
    return el ? itemKey(el) : "";
  };

  const readAssistant = (el) => {
    const target = el || lastAssistant();
    if (def.useQwenNet && (!el || el === lastAssistant())) {
      const qn = readQwenNet();
      if (qn && qn.text && qn.text.length > 0) {
        const domText = target ? extractText(target) : "";
        if (qn.text.length >= domText.length * 0.85) return qn.text;
      }
    }
    if (!target) return "";
    syncChatgptCm();
    const replyNode = S.reply ? target.querySelector(S.reply) : null;
    return extractText(replyNode || target);
  };

  const itemText = (el) => (isAssistantItem(el) ? readAssistant(el) : extractText(el));
  const streamLen = (el) => readAssistant(el).length;

  const isHardGenerating = () => {
    if (queryFirst(S.stopBtn)) return true;
    if (S.streaming && safeQueryAll(S.streaming).some(isVisible)) return true;
    if (def.useQwenNet) {
      const qn = readQwenNet();
      if (qn && qn.done === false && qn.t && Date.now() - qn.t < 15000) return true;
    }
    return false;
  };

  const isGenerating = () => isHardGenerating();
  const isBusyNow = () => isHardGenerating();

  const stopGeneration = () => {
    const btn = queryFirst(S.stopBtn);
    if (btn && !btn.disabled) {
      btn.click();
      return true;
    }
    return false;
  };

  const findSendBtn = () => {
    const ed = getEditor();
    const scope = (ed && S.composer && ed.closest(S.composer)) || document;
    return queryFirst(S.sendBtn, scope) || queryFirst(S.sendBtn, document);
  };

  const typeAndSend = async (text) => {
    const wasLocked = _inputLocked;
    if (wasLocked) setInputLock(false);
    if (!setEditorText(text)) return false;
    await new Promise((r) => setTimeout(r, 120));
    const btn = findSendBtn();
    if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
      btn.click();
      return true;
    }
    const ed = getEditor();
    if (ed) {
      const evInit = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, ctrlKey: !!def.ctrlEnterFallback };
      ed.dispatchEvent(new KeyboardEvent("keydown", evInit));
      ed.dispatchEvent(new KeyboardEvent("keyup", evInit));
      return true;
    }
    return false;
  };

  const installSendHooks = (onSend) => {
    if (_sendHooked || typeof onSend !== "function") return;
    _sendHooked = true;
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          const ed = getEditor();
          if (ed && (e.target === ed || ed.contains(e.target))) {
            try { onSend(editorText()); } catch {}
          }
        }
      },
      true
    );
    document.addEventListener(
      "click",
      (e) => {
        const btn = findSendBtn();
        if (btn && (e.target === btn || btn.contains(e.target))) {
          try { onSend(editorText()); } catch {}
        }
      },
      true
    );
  };

  const conversationKey = () => {
    const path = (typeof location !== "undefined" ? location.pathname : "/").replace(/\/+$/, "") || "/";
    return `${def.id}:${path}`;
  };

  const isFreshChat = () => {
    const path = (typeof location !== "undefined" ? location.pathname : "/").replace(/\/+$/, "") || "/";
    return (def.freshPaths || ["/", "/new"]).includes(path) || allItems().length === 0;
  };

  const chatIsEmpty = () => allItems().length === 0;

  const openNewChat = () => {
    const btn = queryFirst(S.newChatBtn);
    if (btn) {
      btn.click();
      return true;
    }
    const target = (def.freshPaths && def.freshPaths[0]) || "/";
    if (typeof location !== "undefined" && location.pathname !== target) {
      location.href = target;
      return true;
    }
    return false;
  };

  const barMount = () => {
    const ed = getEditor();
    if (ed && S.composer) {
      const box = ed.closest(S.composer);
      if (box) return box;
    }
    return (ed && ed.parentElement) || document.body;
  };

  const attachImages = async (files) => {
    if (!def.supportsVision || !files || !files.length) return false;
    const input = document.querySelector(S.fileInput || 'input[type="file"]');
    if (!input) return false;
    try {
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(f);
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    } catch {
      return false;
    }
  };

  const findButtonByText = (re) => {
    const btns = Array.from(document.querySelectorAll("button"));
    return btns.find((b) => isVisible(b) && !b.disabled && re.test((b.innerText || b.getAttribute("aria-label") || "").trim())) || null;
  };

  const findContinueBtn = () => findButtonByText(/^(continue(\s+generating)?|ทำต่อ|สร้างต่อ)$/i);
  const clickContinueBtn = () => {
    const b = findContinueBtn();
    if (!b) return false;
    b.click();
    return true;
  };

  const clickRegenerateBtn = () => {
    const b = findButtonByText(/^(regenerate|retry|try again|ลองใหม่|สร้างใหม่)$/i);
    if (!b) return false;
    b.click();
    return true;
  };

  const scanError = () => {
    const nodes = safeQueryAll(S.errorSurfaces).filter(isVisible);
    for (const n of nodes) {
      const txt = (n.innerText || n.textContent || "").trim();
      if (txt && txt.length < 300 && /(error|limit|rate|network|failed|something went wrong|ผิดพลาด|เกินขีดจำกัด)/i.test(txt)) {
        return txt;
      }
    }
    return null;
  };

  const classifyText = (text) => {
    const t = String(text || "");
    if (/###(LUA|MCP_TOOL)/i.test(t)) return "tool";
    if (/⟦ZS-(SYS|RES|COMPACT|HANDOFF)⟧/.test(t)) return "system";
    return "chat";
  };

  const findToolBlockSpot = (el) => {
    const target = el || lastAssistant();
    if (!target) return null;
    const codes = safeQueryAll(S.codeWrap, target);
    return codes.length ? codes[codes.length - 1] : target;
  };

  const chipAnchor = (el) => (def.chipAtItemLevel ? el : (el && S.reply && el.querySelector(S.reply)) || el);
  const chipAppend = (el, chip) => {
    const anchor = chipAnchor(el);
    if (!anchor || !chip) return false;
    anchor.appendChild(chip);
    return true;
  };
  const chipTrailRef = (el) => chipAnchor(el);

  const snapshot = () => ({
    provider: def.id,
    conversationKey: conversationKey(),
    userCount: userCount(),
    assistantCount: assistantCount(),
    lastAssistantId: lastAssistantId(),
    generating: isGenerating(),
    streamLen: streamLen(),
  });

  const adapter = {
    id: def.id,
    displayName: def.displayName,
    supportsVision: def.supportsVision,
    timings: def.timings,
    thinkingSel: S.thinking,
    chipAtItemLevel: def.chipAtItemLevel,
    reliableCounts: def.reliableCounts,
    promptExtra: def.promptExtra,
    resendSystemEvery: def.resendSystemEvery,
    selectors: S,
    init: () => true,
    conversationKey,
    isFreshChat,
    chatIsEmpty,
    openNewChat,
    getEditor,
    editorText,
    setEditorText,
    setInputLock,
    enforceComposer: () => !!getEditor(),
    ensureComposerReady: async () => !!getEditor(),
    typeAndSend,
    installSendHooks,
    stopGeneration,
    barMount,
    attachImages,
    allItems,
    isUserItem,
    isAssistantItem,
    userCount,
    assistantCount,
    lastAssistant,
    lastAssistantId,
    itemKey,
    itemText,
    readAssistant,
    streamLen,
    snapshot,
    classifyText,
    isGenerating,
    isHardGenerating,
    isBusyNow,
    findToolBlockSpot,
    chipAnchor,
    chipAppend,
    chipTrailRef,
    findContinueBtn,
    clickContinueBtn,
    clickRegenerateBtn,
    scanError,
    captchaPresent: () => !!document.querySelector('iframe[src*="captcha"], iframe[src*="turnstile"], #cf-turnstile'),
    modeWarning: () => null,
    overlayBlocking: () => false,
    unstableWarning: () => null,
    isComparisonTurn: () => false,
    resolveComparison: () => false,
    turnHalted: () => false,
    replyUnsettled: () => isHardGenerating(),
    isTooLongMsg: () => {
      const err = scanError();
      return !!(err && /(too long|length limit|context|ยาวเกินไป)/i.test(err));
    },
  };

  if (typeof window !== "undefined") {
    window.ZS = window.ZS || {};
    window.ZS.provider = adapter;
    window.ZS.getProvider = () => adapter;
    window.ZSProvider = adapter;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = adapter;
  }
})();
