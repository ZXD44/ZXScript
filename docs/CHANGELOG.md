# Changelog

All notable changes to ZXScript are documented here.

## [Unreleased]

### Audit Pass (2026-11-15)
- **A normal stop no longer force-kills every Roblox Studio** (data-loss bug, against `docs/RULES.md` §1.4): `agent.js stopLoop()` and `bridge-state.stop()` sent `kill_all`, which terminates *every* Studio process on the machine - including a Studio the user opened with unsaved work in it. Both now use `studio_close_owned` / `native_stop`, where the native host compares the launch marker with the running process start time and only closes a Studio this install launched. `kill_all` stays available as an explicit emergency (`stopLoop({ killAll: true })`, the dedicated Kill All buttons). The agent and popup toasts no longer claim every program was closed when it was not.
- **Luau sanitizer corrupted valid `if/elseif` chains**: `elseif ... then` was counted as a new block opener, so a valid chain looked one `end` short and the single-deficit auto-repair appended a stray `end` - turning working code into a syntax error the model then had to debug. `elseif` no longer counts as an opener; covered by `bridge/tests/test_luau_sanitizer.py`.
- **`bridge/script_backup.py` could not be imported on Python 3.10-3.13**: a function return annotation used `Tuple` without importing it. Python 3.14 evaluates annotations lazily (PEP 649), which hid the break locally while CI on 3.10/3.12 would have failed at import. Import added, and the sanitizer + backup suites now run in CI.
- **Process probes are cached for 2s** (`studio_watcher._cached`): `tasklist`, PowerShell and `netstat` were re-spawned by the 4s watcher loop, by every status broadcast (one per tool call) and by each "is Studio open?" branch. `kill_studio_processes()` clears the cache so a kill is observed immediately.
- **`core/tools.js` clears its hard-cap timer**: every tool call left a 2.5-minute timer (and its closure) alive in the tab after the call had already settled.
- **`bridge/doctor.py`**: the "Directory Permissions" check now actually writes to `projects/`; it only probed `logs/` while reporting that both were writable.
- **New `zxscript-extension/tests/test-manifest.js`** (registered in CI): every manifest-listed file exists, no `core/` or `providers/` file is orphaned, every content-script origin has a host permission and is present in `background.js` `PROVIDER_URLS`, referenced icons exist and stay web-accessible, and `manifest.json` / `version.json` / `VERSION` agree.

### Bridge On/Off State Consolidation & Verified Start/Stop
- **Single source of truth for the bridge lifecycle**: new `zxscript-extension/core/bridge-state.js` owns the "is Studio ready?" rule (`derive()` → 5 phases: `stopped` / `offline` / `waiting-studio` / `waiting-place` / `ready`), the start/stop/restart success rules, and the shared `waitForReady()` poll. The action bar, menu drawer, connect modal and popup no longer re-implement them. See [`docs/BRIDGE_STATE.md`](./BRIDGE_STATE.md).
- **"Stop" now really stays stopped**: a user-initiated stop sets a persisted `stopRequested` intent (`chrome.storage.session`), so the content script's 5s status poll and the keepalive alarm can no longer resurrect the socket. The extension re-arms only on an explicit start/reconnect or when it detects that `start.bat` was launched manually.
- **Honest results**: `stop` reports failure when the port is still held, `restart` reports failure while offline, and a missing native host is translated into a "open start.bat first" hint instead of an English Chrome error. A stale socket's `onclose` can no longer wipe the live connection's state.
- **`bridge/native_host.py`**: `start` now waits for the port and surfaces startup failures (with a log tail), `stop` verifies termination before answering, `find_bridge_pid()` matches the LISTENING row only, and the autostart registry entry now carries the action word the CLI understands (it silently did nothing before).
- **One Studio process killer**: `kill_studio_processes()` now lives in `bridge/studio_watcher.py` only. `bridge_server.py` (WS `kill_all`) and `native_host.py` (popup/action-bar stop) used to carry separate copies that had already drifted (the bridge copy dropped the PowerShell wildcard quotes).
- **Start opens Studio, stop closes it (only what we opened)**: `native_host.start` used to skip Studio entirely when the bridge was already running, so "start" could report success with no Studio window. Start now always ensures Studio is open, and it drops a marker when *it* launched Studio; `stop` consumes that marker and closes Studio, then answers `studio_closed`. A Studio the user opened themselves is never touched, and `restart` keeps Studio open. The marker is now checked against time, not just existence: stop compares the marker's timestamp with the start time of the Studio that is running now (`studio_watcher.should_close_studio`), so a marker left behind by an earlier launch can no longer close a Studio the user reopened by hand — the case where "stop" could have thrown away their open place. Covered by `bridge/tests/test_studio_ownership.py` (also in CI).
- **Provider contract test (ChatGPT included)**: new `tests/test-provider-contract.js` loads `deepseek.js`, `chatgpt.js` and `claude.js` against a stub DOM and asserts each still exports the 15 members `core/` calls on every turn, plus a type check and a report of the guarded members a site omits. `test-chatgpt.js` already covered ChatGPT's reading paths; this covers the interface between it and the core.
- **Status line / stop button lifecycle under test**: `tests/test-action-flow.js` now drives `window.ZS.ui` through stopped → started → connected → HUD text → stopping → stopped → started again, asserting `#zs-state .zs-state-txt` content and `#zs-stop` visibility, label and `disabled` at each step (this is the "ดีเล" regression: a stop that left the button stuck on "กำลังหยุด…").
- **Notification icon**: both notification handlers used `iconUrl: "icon-128.png"`, which Chrome resolves against the extension root — the file lives at `icons/icon-128.png`, so `chrome.notifications.create` failed silently and the "งานเสร็จแล้ว" alert never appeared. Now `icons/icon-128.png` in both places.
- **Docs refreshed**: `README.md` rewritten as a short centered page (4-step start, what it can do, supported sites, troubleshooting, dev/test section), and `docs/BRIDGE_STATE.md`, `ROADMAP.md`, `RULES.md`, `NEXT_STEPS.md`, `ZXScript_Guide.md` and `CRITICAL_ISSUES.md` updated to match the current behaviour (including replacing absolute `file:///C:/Users/...` links with repo-relative ones).
- **Tests & CI**: added `tests/test-lifecycle.js` (bridge on/off + `bridge-state`) and `tests/test-agent-loop.js` (agent start/stop mid-stream); CI test paths corrected to `zxscript-extension/tests/`, new suites registered, and the bridge helper step now imports from `bridge.tool_dispatcher`. `tests/test-action-flow.js` now reads its load order from `manifest.json` (a hardcoded copy silently stopped guarding order) and runs in CI, so a content-script that a UI file depends on can no longer go missing unnoticed.

- **Bridge socket now requires a per-run token**: a WebSocket has no CORS, so any page the user visited could dial `ws://127.0.0.1:17613` and run `execute_luau` or kill Studio. `bridge.py` writes a fresh `logs/bridge.token` on every start and `bridge_server.is_authorized()` rejects a handshake without it (close 4001, before any state or status is exposed). The extension fetches the token through the native host (`action: token`) before dialing; a dropped socket clears the cached token so a restarted bridge is picked up. Covered end to end by `bridge/tests/test_bridge_security.py` (real server, real clients).
- **One Studio launch marker for both launchers**: the marker used to live only in `native_host.py`, so a Studio opened by `start.bat` (which launches through `bridge.py`) could never be closed by stop, while the two path constants were free to drift. `bridge/studio_watcher.py` now owns `mark_studio_launched` / `read_studio_launch_marker` / `clear_studio_launch_marker`; both launchers call it and `native_host` no longer keeps its own path.
- **Place name is cached for 10s** (`tool_dispatcher.get_active_place_name`): it was probed over MCP on every tool call, including reads, just to label a backup folder.
- **Backup filenames no longer collide**: two edits of the same script inside one second overwrote the earlier snapshot; a numeric suffix is added instead.

## [0.0.4] - 2026-11-01

### Discord Cyber Dragon UI & Performance Tuning
- **Discord Cyber Dragon UI Theme & Blurple Accents**:
  - Re-themed the entire user interface to Discord dark aesthetics: `#23272a` (primary background/floating bar), `#2b2d31` (secondary surfaces/cards), `#1e1f22` (dark header/input backdrops), `#2f3136` (subtle borders), and authentic Discord Blurple (`#5865F2`).
  - Active selection states updated from green (`#57f287`) to Discord Blurple (`#5865F2`) across AI model selection pills, menu badges, popup tabs, tab indicator dots, and text selection highlights (`::selection`).
  - Applied Discord typography (`gg sans`, `Noto Sans`, `Helvetica Neue`, sans-serif) across all UI elements.
- **Organic Wing Dynamics & Smooth Flight Cycles**:
  - Re-tuned dragon wing flap animations to natural, majestic flight intervals: 4.8s idle cycle (calm breathing flight), 3.6s hover cycle, and 2.5s active execution boost.
  - Maintained zero-gap symmetrical anchor geometry with GPU hardware acceleration (`transform: translate3d(...)`).
- **Streamlined & Compact `zs-menu` UI (40% Footprint Reduction)**:
  - Shrunk menu drawer width from 480px to 290px for a clean, non-intrusive screen footprint.
  - Reorganized into an approachable, user-friendly layout: quick AI model selection pills, one-click bridge launch, and folded MCP terminal expander.
  - Eliminated emoji clutter in favor of clean typography and minimalist status dots.
- **Action Bar Viewport Centering & Rendering Stability**:
  - Restored pure CSS-driven horizontal centering (`left: 50% !important; transform: translateX(-50%) !important;`), eliminating fragile JavaScript coordinate overrides.
  - Removed layout containment (`contain: layout style`) on `#zs-root` that broke fixed positioning on web chat pages.
- **Headless Studio Connection Verification**:
  - Added user cancellation verification and graceful rollback to the connection prompt flow.
  - Verified active Studio instance connectivity prior to headless bridge execution.
- **Real Emergency Stop & Process Termination Engine (Kill All)**:
  - Overhauled #zs-stop button and stopLoop(): instantaneously cancels in-flight AI stream generation, invalidates bootstrap startup generation (startGen++), immediately settles tool promises in 0ms (	oolSettle), unlocks composer inputs, and clears overlay covers.
  - Resolved turn completion race condition in agentLoop: eliminated ghost 'งานเสร็จสิ้นเรียบร้อยแล้ว!' banners and completion chimes on aborted loops.
  - Added OS-level process termination across bridge server and native host: forcefully executes taskkill against RobloxStudioBeta.exe, RobloxStudio.exe, Bloxstrap.exe, and StudioMCP.exe.
  - Added dedicated emergency 'บังคับปิด Studio ทั้งหมด (Kill All)' actions in the Action Bar, zs-menu drawer, and popup extension.
- **Thai Language UX Polish**:
  - Polished all Thai copy across Action Bar, menu drawer, modals, popup, and notification toasts into natural, fluent, grammatically sound Thai.


---

## [0.0.3] - 2026-10-31

### Clean Architecture & Refactoring (Senior Architect Overhaul)
- **Hard Line Limit Conformance (< 500-600 Lines)**: Every monolithic file across the backend and frontend was refactored into cohesive, single-responsibility modules:
  - `bridge/bridge.py` decomposed into `constants.py`, `config_manager.py`, `mcp_server.py`, `studio_watcher.py`, `tool_dispatcher.py`, and `bridge_server.py`.
  - `zxscript-extension/core/main.js` (previously 4,951 lines) decomposed into `constants.js`, `icons.js`, `audio.js`, `camouflage.js`, `ui-bar.js`, `ui-menu.js`, `ui-modals.js`, `tools.js`, `response-watcher.js`, `agent.js`, and `main.js`.
  - Stylesheet modularization: `overlay.css` decomposed into `overlay.css`, `menu.css`, `modals.css`, and `chips.css`.
  - Popup modularization: extracted `popup.css` and `popup-modal.css` from `popup.html`.
  - Directory structure reorganization: organized `zxscript-extension` into clean subfolders (`icons/`, `popup/`, `styles/`, `core/`, `providers/`, `tests/`).
- **Headless Native Messaging Bridge (`CREATE_NO_WINDOW`)**:
  - Implemented background headless execution in `bridge/native_host.py` and compiled standalone `bridge/native_host.exe`.
  - Replaced the browser native prompt dialog with a custom in-page security modal and live streaming log terminal.
  - Bridge launches without popping up an external CMD window.
- **Impeccable Style UI Overhaul**:
  - Full alignment with [impeccable.style](https://impeccable.style/) principles: minimalist aesthetics, 60fps rendering, neutral dark palette, and slim 5px pill scrollbars.
  - Complete elimination of emoji clutter across all buttons, status indicators, and notification banners.
  - Restructured Thai text to be terse, high-density, and structured into clean, readable paragraphs.
- **34 Ready-to-Run Roblox Studio Tools**: Expanded tool discovery and Luau executor for modern Roblox engine 0.744 / Luau 0.743.
- **Critical Action Bar & Bootstrap Injection Fix**: Fixed failure where clicking "▶ เริ่มทำงาน" did not inject the initial system prompt to the AI composer. Exported `window.ZSProvider` across all 9 providers, corrected `manifest.json` load order, eliminated premature bailout in `landed()`, and removed silent early exit on non-empty chats. Full incident analysis recorded in [`docs/CRITICAL_ISSUES.md`](./CRITICAL_ISSUES.md).
- **Red Dragon Wings & Flapping Dynamics Overhaul**:
  - Enlarged dragon wings (+43%, from $46\times 26\text{px}$ to $66\times 37\text{px}$) with crimson ember glow drop shadows.
  - Symmetrical coordinate calibration: fixed detached gap on the right wing using precision reflection geometry (`left: -42px`, `right: 6px`, `transform-origin: calc(100% - 9px) 50%`) ensuring 0.00px error symmetry across all frames.
  - Fluid multi-phase flapping animation: implemented organic 5-stage flight cycles (`zs-wing-flap-left`, `zs-wing-flap-right`) with 2.0s standby, 1.0s active tool-run boost, and 1.4s hover cycle.
  - Removed `!important` from base `transform` selectors conforming to W3C CSS Animations Level 1 cascade rules, eliminating animation freeze.
  - Enforced `display: none !important;` on all `[hidden]` elements (`#zs-stop[hidden]`, `#zs-state[hidden]`), preventing idle button leakage.
- **Single Source of Truth (SSOT) Version Management Engine**:
  - Centralized project versioning into `version.json` and `VERSION` at the repository root.
  - Python bridge (`bridge/constants.py` and `bridge/__init__.py`) dynamically resolves version at runtime from SSOT with PyInstaller frozen environment support.
  - Browser extension (`zxscript-extension/core/constants.js`) dynamically resolves version via `chrome.runtime.getManifest().version` with shared `window.ZS.VERSION` / `A.version` exports.
  - Developed universal 1-click synchronizer script `scripts/bump_version.py` and root shortcut `bump-version.bat` supporting `--patch`, `--minor`, `--major`, and `--check` across all 16 target files.

---

## [0.0.2] - 2026-10-30

### Added & Enhanced
- **9 AI Platforms Supported**: Added full native support for **Claude AI** (`claude.ai`) and **Z.ai** (`z.ai`, `www.z.ai`, `chat.z.ai`) alongside DeepSeek, ChatGPT, Gemini, Qwen, Kimi, Meta AI, and Arena.
- **33 Roblox Studio Tools**: Expanded toolset to 33 ready-to-run tools with enhanced parameters and script-chunking support.
- **Dynamic Island Morph Action Bar**:
  - Compact mini-capsule in idle/standby mode (`max-width: 440px`) to keep the chat viewport completely unobstructed.
  - Smooth morphing expansion into active HUD (`max-width: 560px`) with cubic-bezier transition when AI is executing tools.
- **Smart Error Notification System**: Categorized banners for Roblox Studio, Bridge Server, AI Model, and Context Limits with 1-click action triggers.
- **ChatGPT Auto-Recovery Engine**: Auto-detection of empty streams and autonomous continuation.
- **Web Audio Chimes**: Synthesized notification chimes via Web Audio API.

---

## [0.0.1] - 2026-10-25

### Initial Release
- Core WebSocket bridge connecting web browser extensions with Roblox Studio MCP server.
- Undo support via `ChangeHistoryService`.
- Vanilla Roblox Studio & Bloxstrap auto-detection.
- Modern Luau conversion (`task.wait`, `task.spawn`).
