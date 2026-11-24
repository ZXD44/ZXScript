// SPDX-License-Identifier: GPL-3.0-or-later
// core/provider-registry.js - Unified 25+ AI platform definitions & Universal fallback.
(() => {
  "use strict";

  const DEFAULT_TIMINGS = {
    GEN_IDLE_MS: 1500,
    REASON_IDLE_MS: 12000,
    WARMUP_MS: 45000,
    REASON_NOREPLY_MS: 90000,
    STABLE_MS: 8000,
    RESPONSE_TIMEOUT_MS: 300000,
  };

  const UNIVERSAL_SELECTORS = {
    userItem: '[data-message-author-role="user"], [data-role="user"], .user-message, .user-query, user-query, [class*="user-message"], [class*="userMessage"]',
    assistantItem: '[data-message-author-role="assistant"], [data-role="assistant"], .assistant-message, [class*="assistant-message"], [class*="assistantMessage"], model-response, .markdown-body, .markdown, .prose',
    reply: '.markdown-body, .markdown, [class*="markdown"], .prose, [class*="prose"], message-content',
    thinking: 'ms-thought-chunk, [data-testid="thought"], [data-testid="thinking-content"], .thought, [class*="thought"], [class*="thinking"], [class*="reasoning"], .ds-think-content, div.ant-thinking',
    editor: [
      'div.ProseMirror[contenteditable="true"]',
      'div[data-lexical-editor="true"]',
      'div[role="textbox"][contenteditable="true"]',
      'div[contenteditable="true"]',
      'textarea',
    ],
    composer: 'form, fieldset, [class*="composer"], [class*="input-area"], [class*="chat-input"]',
    sendBtn: [
      'button#send-message-button',
      'button[data-testid="send-button"]',
      'button[data-testid*="send" i]',
      'button[aria-label*="Send" i]',
      'button[aria-label*="Submit" i]',
      'button[aria-label*="ส่ง" i]',
      'button[aria-label*="发送"]',
      'button[type="submit"]',
    ],
    stopBtn: [
      'button[data-testid*="stop" i]',
      'button[aria-label*="Stop" i]',
      'button[title*="Stop" i]',
      'button[aria-label*="หยุด" i]',
      'button[aria-label*="停止"]',
      'button[title*="停止"]',
      'button[class*="stop" i]',
      '.stop-button',
    ],
    newChatBtn: [
      'a[href="/new"]',
      'a[href="/"]',
      'button[data-testid*="new-chat" i]',
      'button[aria-label*="New chat" i]',
      'button[title*="New chat" i]',
      'a[aria-label*="New chat" i]',
      'button[aria-label*="แชทใหม่" i]',
    ],
    fileInput: 'input[type="file"]',
    codeWrap: 'div.code-block, pre:has(code), pre, div[class*="code-block"]',
    errorSurfaces: '[role="alert"], [class*="toast"], [class*="error"], [class*="alert"]',
  };

  const PROVIDERS = [
    {
      id: "chatgpt",
      displayName: "ChatGPT",
      match: (h) => h.includes("chatgpt.com") || h.includes("chat.openai.com"),
      supportsVision: true,
      editorMode: "prosemirror",
      useChatgptCm: true,
      freshPaths: ["/", "/g/"],
      selectors: {
        userItem: '[data-message-author-role="user"], article[data-turn="user"]',
        assistantItem: 'div[data-message-author-role="assistant"], [data-message-author-role="assistant"], article[data-turn="assistant"]',
        reply: '.markdown, .prose',
        editor: ['#prompt-textarea', 'div.ProseMirror[contenteditable="true"]', 'textarea[name="prompt-textarea"]', 'div[role="textbox"][contenteditable="true"]', 'textarea'],
        sendBtn: ['button[data-testid="send-button"]', 'button[data-testid="composer-submit-button"]', '#composer-submit-button', 'button[aria-label*="Send prompt" i]', 'button[aria-label*="Send" i]', 'button[aria-label*="ส่ง" i]', 'form button[type="submit"]'],
        stopBtn: ['button[data-testid="stop-button"]', '#composer-submit-button[data-testid="stop-button"]', 'button[aria-label="Stop streaming" i]', 'button[aria-label="Stop generating" i]', 'button[aria-label="หยุดการสร้าง" i]', 'button[aria-label="หยุด" i]'],
        streaming: '.result-streaming, [data-is-streaming="true"]',
        newChatBtn: ['a[href="/"]', 'button[data-testid="create-new-chat-button"]', 'button[aria-label*="New chat" i]', 'a[aria-label*="New chat" i]'],
      },
    },
    {
      id: "claude",
      displayName: "Claude",
      match: (h) => h.includes("claude.ai"),
      supportsVision: true,
      editorMode: "prosemirror",
      chipAtItemLevel: true,
      freshPaths: ["/", "/new", "/chats"],
      selectors: {
        userItem: 'div[data-testid="user-message"], [data-message-author-role="user"], div.font-user-message',
        assistantItem: 'div[data-is-streaming], div.font-claude-response, div.font-claude-message, [data-message-author-role="assistant"]',
        reply: 'div[class*="standard-markdown"], .standard-markdown, .prose',
        editor: ['div[data-testid="chat-input"][contenteditable="true"]', 'div.ProseMirror[contenteditable="true"]', 'fieldset div[contenteditable="true"]', 'div[contenteditable="true"][role="textbox"]', 'div[contenteditable="true"]'],
        composer: 'fieldset, div:has(> div.ProseMirror), div.relative:has(div[contenteditable="true"])',
        sendBtn: ['button[aria-label="Send message" i]', 'button[aria-label="Send Message"]', 'button[data-testid="send-button"]', 'button[aria-label*="Send" i]', 'fieldset button[type="submit"]'],
        stopBtn: ['button[aria-label="Stop response" i]', 'button[aria-label="Stop generating" i]', 'button[data-testid="stop-button"]', 'fieldset button[aria-label*="Stop" i]', 'form button[aria-label*="Stop" i]'],
        streaming: '[data-is-streaming="true"]',
        newChatBtn: ['a[href="/new"]', 'button[aria-label*="New chat" i]', 'a[aria-label*="New chat" i]', 'button[data-testid="new-chat-button"]'],
      },
    },
    {
      id: "gemini",
      displayName: "Gemini",
      match: (h) => h.includes("gemini.google.com"),
      supportsVision: true,
      editorMode: "quill",
      freshPaths: ["/", "/app"],
      selectors: {
        userItem: 'user-query, .user-query-container',
        assistantItem: 'model-response',
        reply: 'message-content',
        editor: ['.ql-editor[contenteditable="true"]', 'rich-textarea [contenteditable="true"]', 'div[role="textbox"][contenteditable="true"]'],
        composer: 'input-area-v2, .input-area-container, .input-area',
        newChatBtn: ['button[aria-label*="New chat" i]', 'a[aria-label*="New chat" i]', 'button[data-test-id="new-chat-button"]', 'a[href="/app"]', 'button[aria-label*="แชทใหม่" i]'],
      },
    },
    {
      id: "aistudio",
      displayName: "AI Studio",
      match: (h) => h.includes("aistudio.google.com"),
      supportsVision: true,
      editorMode: "textarea",
      ctrlEnterFallback: true,
      selectors: {
        userItem: 'ms-chat-turn[data-turn-role="User"], .user-prompt-container',
        assistantItem: 'ms-chat-turn[data-turn-role="Model"], .model-prompt-container',
        reply: '.turn-content, ms-cmark-node',
        editor: ['ms-autosize-textarea textarea', 'textarea[aria-label*="prompt" i]', 'textarea[placeholder*="Type" i]', 'textarea'],
        sendBtn: ['ms-run-button button', 'button[aria-label="Run"]', 'button[aria-label*="Run" i]'],
        stopBtn: ['button[aria-label*="Stop" i]', 'ms-run-button button.stoppable', 'button:has(mat-icon[fonticon="stop"])'],
      },
    },
    {
      id: "deepseek",
      displayName: "DeepSeek",
      match: (h) => h.includes("deepseek.com"),
      supportsVision: false,
      editorMode: "textarea",
      freshPaths: ["/"],
      selectors: {
        userItem: '.ds-message:not(:has(.ds-markdown))',
        assistantItem: '.ds-message:has(.ds-markdown)',
        reply: '.ds-markdown',
        thinking: '.ds-think-content, [class*="think"]',
        editor: ['textarea'],
        newChatBtn: ['div[class*="new-chat" i]', 'button[aria-label*="New chat" i]', 'a[href="/"]'],
      },
    },
    {
      id: "grok",
      displayName: "Grok",
      match: (h, p) => h.includes("grok.com") || (h.includes("x.com") && p.includes("grok")),
      supportsVision: true,
      editorMode: "prosemirror",
      selectors: {
        userItem: '[data-testid="message-bubble-user"], [class*="user-message"]',
        assistantItem: '.response-content-markdown, [data-testid="message-bubble-assistant"], [class*="message-bubble"] .markdown',
        editor: ['div.ProseMirror[contenteditable="true"]', 'textarea[aria-label*="Ask" i]', 'textarea[placeholder*="Ask" i]', 'div[contenteditable="true"][role="textbox"]', 'textarea'],
        sendBtn: ['button[aria-label="Submit"]', 'button[aria-label*="Send" i]', 'button[type="submit"]'],
        stopBtn: ['button[aria-label*="Stop" i]', 'button[data-testid*="stop" i]'],
      },
    },
    {
      id: "copilot",
      displayName: "Copilot",
      match: (h) => h.includes("copilot.microsoft.com") || h === "copilot.com" || h.endsWith(".copilot.com"),
      supportsVision: true,
      editorMode: "textarea",
      selectors: {
        userItem: '[data-content="user-message"], [class*="user-message"]',
        assistantItem: '[data-testid="ai-message"], [data-content="ai-message"], [class*="ai-message"], .ac-textBlock',
        editor: ['textarea#userInput', 'textarea#searchbox', 'textarea[placeholder*="Message" i]', 'div[contenteditable="true"][role="textbox"]', 'textarea'],
        sendBtn: ['button[data-testid="submit-button"]', 'button[aria-label="Submit message" i]', 'button[aria-label="Submit" i]', 'button[title="Submit" i]', 'button[aria-label*="Send" i]', 'button[aria-label*="ส่ง" i]'],
        stopBtn: ['button[data-testid="stop-button"]', 'button[aria-label="Stop responding" i]', 'button[aria-label*="Stop" i]', 'button[title*="Stop" i]', 'button[aria-label*="หยุด" i]'],
      },
    },
    {
      id: "perplexity",
      displayName: "Perplexity",
      match: (h) => h.includes("perplexity.ai"),
      supportsVision: true,
      editorMode: "contenteditable",
      selectors: {
        userItem: 'h1, div[class*="userQuery"]',
        assistantItem: '[data-testid="answer"], div[class*="prose"]',
        editor: ['div#ask-input[contenteditable="true"]', 'textarea[placeholder*="Ask" i]', 'textarea[placeholder*="Follow" i]', 'div[contenteditable="true"][role="textbox"]', 'textarea'],
        sendBtn: ['button[data-testid="submit-button"]', 'button[aria-label*="Submit" i]', 'button[aria-label*="Send" i]', 'button[type="submit"]'],
        stopBtn: ['button[aria-label="Stop"]', 'button[data-testid="stop-button"]', 'button[aria-label*="Stop" i]'],
      },
    },
    {
      id: "poe",
      displayName: "Poe",
      match: (h) => h.includes("poe.com"),
      supportsVision: true,
      editorMode: "textarea",
      selectors: {
        userItem: '[class*="Message_humanMessageBubble"]',
        assistantItem: '[class*="Message_botMessageBubble"]',
        editor: ['textarea[class*="ChatMessageInput_textInput"]', 'textarea[class*="GrowingTextArea"]', 'textarea'],
        sendBtn: ['button[class*="ChatMessageSendButton_sendBtn"]', 'button[aria-label*="Send" i]'],
      },
    },
    {
      id: "qwen",
      displayName: "Qwen",
      match: (h) => h.includes("qwen.ai"),
      supportsVision: true,
      editorMode: "textarea",
      useQwenNet: true,
      selectors: {
        editor: ['textarea#chat-input', 'textarea[placeholder*="Ask" i]', 'div.ProseMirror[contenteditable="true"]', 'textarea'],
      },
    },
    {
      id: "mistral",
      displayName: "Mistral",
      match: (h) => h.includes("mistral.ai"),
      supportsVision: true,
      editorMode: "prosemirror",
      selectors: {
        editor: ['div.ProseMirror[contenteditable="true"]', 'textarea[placeholder*="Ask" i]', 'textarea'],
      },
    },
    {
      id: "kimi",
      displayName: "Kimi",
      match: (h) => h.includes("kimi.ai") || h.includes("kimi.com") || h.includes("kimi.moonshot.cn"),
      supportsVision: true,
      editorMode: "lexical",
      selectors: {
        editor: ['div.chat-input-editor[contenteditable="true"]', 'div[data-lexical-editor="true"]', 'div[contenteditable="true"]', 'textarea'],
      },
    },
    {
      id: "zai",
      displayName: "Z.ai",
      match: (h) => h.includes("z.ai") || h.includes("chatglm.cn"),
      supportsVision: true,
      editorMode: "textarea",
      selectors: {
        editor: ['textarea#chat-input', 'textarea[placeholder*="Ask" i]', 'div[contenteditable="true"]', 'textarea'],
      },
    },
    {
      id: "meta",
      displayName: "Meta AI",
      match: (h) => h.includes("meta.ai"),
      supportsVision: true,
      editorMode: "lexical",
      selectors: {
        editor: ['div[data-lexical-editor="true"]', 'div[role="textbox"][contenteditable="true"]', 'textarea'],
      },
    },
    {
      id: "huggingface",
      displayName: "HuggingChat",
      match: (h) => h.includes("huggingface.co"),
      supportsVision: false,
      editorMode: "textarea",
    },
    {
      id: "openrouter",
      displayName: "OpenRouter",
      match: (h) => h.includes("openrouter.ai"),
      supportsVision: true,
      editorMode: "textarea",
    },
    {
      id: "you",
      displayName: "You.com",
      match: (h) => h.includes("you.com"),
      supportsVision: false,
      editorMode: "textarea",
    },
    {
      id: "arena",
      displayName: "LMArena",
      match: (h) => h.includes("lmarena.ai") || h.includes("lmsys.org") || h.includes("arena.ai"),
      supportsVision: true,
      editorMode: "textarea",
    },
    {
      id: "manus",
      displayName: "Manus",
      match: (h) => h.includes("manus.im"),
      supportsVision: true,
      editorMode: "contenteditable",
    },
    {
      id: "genspark",
      displayName: "Genspark",
      match: (h) => h.includes("genspark.ai"),
      supportsVision: true,
      editorMode: "contenteditable",
    },
    {
      id: "duckai",
      displayName: "Duck.ai",
      match: (h) => h.includes("duck.ai"),
      supportsVision: false,
      editorMode: "textarea",
    },
    {
      id: "phind",
      displayName: "Phind",
      match: (h) => h.includes("phind.com"),
      supportsVision: false,
      editorMode: "textarea",
    },
    {
      id: "coze",
      displayName: "Coze",
      match: (h) => h.includes("coze.com"),
      supportsVision: true,
      editorMode: "contenteditable",
    },
    {
      id: "flowith",
      displayName: "Flowith",
      match: (h) => h.includes("flowith.io"),
      supportsVision: true,
      editorMode: "contenteditable",
    },
    {
      id: "minimax",
      displayName: "MiniMax",
      match: (h) => h.includes("minimax.io"),
      supportsVision: true,
      editorMode: "contenteditable",
    },
    {
      id: "local",
      displayName: "Local AI",
      match: (h) => h === "localhost" || h === "127.0.0.1" || h.startsWith("192.168."),
      supportsVision: true,
      editorMode: "textarea",
      selectors: {
        editor: ['#chat-input', 'div.ProseMirror[contenteditable="true"]', 'textarea#prompt-textarea', 'textarea[placeholder]', 'div[contenteditable="true"][role="textbox"]', 'textarea'],
      },
    },
  ];

  const UNIVERSAL_PROVIDER = {
    id: "universal",
    displayName: "Universal AI",
    supportsVision: true,
    editorMode: "contenteditable",
    freshPaths: ["/", "/new"],
  };

  function resolveProvider(hostname, pathname) {
    const h = String(hostname || (typeof location !== "undefined" ? location.hostname : "")).toLowerCase();
    const p = String(pathname || (typeof location !== "undefined" ? location.pathname : "")).toLowerCase();
    const raw = PROVIDERS.find((def) => def.match(h, p)) || UNIVERSAL_PROVIDER;
    const mergedSelectors = Object.assign({}, UNIVERSAL_SELECTORS, raw.selectors || {});
    mergedSelectors.anyItem = `${mergedSelectors.userItem}, ${mergedSelectors.assistantItem}`;
    return Object.assign(
      {
        supportsVision: true,
        editorMode: "contenteditable",
        chipAtItemLevel: true,
        reliableCounts: true,
        promptExtra: "",
        resendSystemEvery: 0,
        freshPaths: ["/", "/new"],
        timings: Object.assign({}, DEFAULT_TIMINGS, raw.timings || {}),
      },
      raw,
      { selectors: mergedSelectors }
    );
  }

  const registry = { DEFAULT_TIMINGS, UNIVERSAL_SELECTORS, PROVIDERS, resolveProvider };
  if (typeof window !== "undefined") {
    window.ZS = window.ZS || {};
    window.ZS.providerRegistry = registry;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = registry;
  }
})();
