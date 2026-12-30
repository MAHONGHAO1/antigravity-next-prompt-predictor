# Antigravity Next Prompt Predictor (`next-prompt-predictor`)

[![Tests](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/actions/workflows/tests.yml/badge.svg)](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/actions/workflows/tests.yml)
[![Release](https://img.shields.io/github/v/release/MAHONGHAO1/antigravity-next-prompt-predictor)](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

> An `aux_pane` **MCP App** plugin for Google Antigravity (`v0.5.0`) that predicts **3–4 owner-grade next instructions** anchored on `<ai_closing_hook>` and zero-leak execution signals, with **3 elastic length modes** (`concise` / `adaptive` / `deep`, multiline bullets supported), **private local Few-Shot style memory**, **short-draft expansion + long-draft prompt polishing**, **one-click card send**, and a **6-key quick-phrase keypad** (left-click send / right-click fill / `Alt+click` append). ([变更记录 / Changelog](CHANGELOG.md))
>
> 为 Google Antigravity 打造的右侧边栏 **MCP App** 下一句预测插件（`v0.5.0`）：默认接入 **Gemini 4 Hydrogen** 与 **Interactions API**（`2026-05-20` 协议），显式锚定 AI 结尾钩子与零泄露执行态，结合**本机私有 Few-Shot 自学习记忆**与**三档弹性字数（简洁 / 自适应 / 深度，支持 2～3 行短分点）**输出 3～4 条高命中下一句，支持**短词扩写 + 长口语一键专业化润色**、**卡片一键⚡直发**与底部 **6 键常用语键盘（左发 / 右填 / Alt+单击追加）**。

---

## Features / 核心特性

- **High-accuracy Owner-grade predictions & 3 elastic length modes / 结尾钩子锚定 + 弹性三档字数**
  - Extracts `<ai_closing_hook>` (final 1–2 paragraphs of the latest AI reply) and zero-leak `<latest_execution_signals>` (sanitized relative filenames + abstract tool kinds + error/pending flags — never code contents or stdout) so `#1 ★` directly answers what the AI just proposed or asked.
  - Drops rigid 60-char caps in favor of **3 top-bar length modes** (`简洁` / `自适应` / `深度`): concise decisive approvals stay 6–40 ZH chars while deep specs expand up to 60–160 ZH chars (hard cap 180) with clean 2–3 line numbered bullets.
  - Stratified `userStyleSamples` captures both quick decisions and multi-line expert prompts.
- **Private local Few-Shot self-learning memory / 本机私有自学习记忆**
  - Automatically logs accepted, edited, and self-written turns into `${PLUGIN_DATA}/style_memory.jsonl` (local-only, secret-scrubbed, rolling 60 entries) via both explicit sidebar sends and passive transcript observation.
  - Retrieves the top 3–4 most relevant historical `AI hook -> real user reply` pairs as Few-Shot context and displays a lightweight local hit-rate badge.
- **Dual-mode draft composer (Expand + Polish) / 短词扩写 + 长口语一键专业化润色**
  - Short keywords (`≤25` chars) trigger **「按草稿扩写」**; longer voice-to-text or multi-line thoughts (`>25` chars) switch automatically to **「专业润色」**, reshaping your raw wording into 4 ready-to-send versions (concise, single-paragraph pro, structured bullets, sharper probe) — works even on empty/new conversations.
- **One-click card send & 6-key quick-phrase keypad / 卡片一键直发 + 6 键常用语键盘**
  - Each candidate card has a one-click **「⚡直发」** button (hidden automatically under anti-cross-talk guard) plus `Alt+1~4` / `Alt+Shift+1~4` shortcuts.
  - Bottom `3 × 2` keypad defaults to: `确认开工`、`继续`、`说人话`、`自查 Review`、`你实测了吗`、`先拷问方案`. **Left-click sends**, **right-click / `Shift+click` fills**, and **`Alt+click` appends** to the current input. Persisted in `${PLUGIN_DATA}/ui_prefs.json`.
- **Gemini 4 / Interactions API & thinking depth / 强推理模型与思考深度可调**
  - Supports `/v1beta/interactions` (`store: false`, `Api-Revision: 2026-05-20`, polymorphic `response_format: { type: "text", mime_type: "application/json", schema }`) with automatic fallback to `generateContent` and a tiered strong-model-first cascade (`4 Carbon` / `4 Neon` / `4 Argon` / `4 Hydrogen` / `3.8 Flash` → `Flash-Lite 3.5` → `Flash-Lite 3.1`) on `400`/`404`/`429`/`503`/timeout.
  - Default model: `gemini-4-hydrogen` with `thinking_level: medium` (`minimal` / `low` / `medium` / `high` selectable in-panel and automatically clamped to each model's supported range; persisted in `${PLUGIN_DATA}/ui_prefs.json`).
  - Dynamic `maxOutputTokens` (`800` / `2048` / `4096` / `8192`), `{ thought: true }` part filtering, and request-sequence preemption so switching models or conversations never gets dropped or overwritten by stale responses.
- **Lock-on binding & anti-cross-talk / 打开即锁定与防串台保护**
  - Filters out `/btw` side questions (`step_index > 0`) and `SYSTEM_MESSAGE` subagent trajectories; drops intermediate background-wait chatter before `SYSTEM_MESSAGE` wakeups.
  - Defaults to locked mode (`followLatest = false`). Switching to preview another conversation disables direct send (`app.sendMessage()`) and shows safe copy + **Set as this window** rebind.
- **Zero background quota burn & strict privacy / 零后台消耗与最小隐私裁剪**
  - No server-side timers or file watchers. Tail-first JSONL reader (`256 KB` → `1 MB` → full fallback) sends only plain-text turns (latest assistant reply uses tail-heavy `30%/70%` truncation so conclusions aren't clipped).
  - API key is sent via `x-goog-api-key` header and scrubbed alongside proxy credentials.
- **Flicker-free sandboxed UI / 零闪烁单文件前端**
  - Single self-contained HTML bundle (`default-src 'none'` CSP compatible). App-only tools omit `resourceUri` to prevent `WebContentsView` remount flicker. Dirty-checked in-place DOM updates preserve card nodes, open `<select>` menus, and the inline keypad editor across polls.

---

## Requirements & Env / 环境与变量配置

- Node.js `>= 20`, Google Antigravity desktop app
- **Required / 必填**：`GEMINI_API_KEY`
  ```bash
  # macOS / Linux
  export GEMINI_API_KEY="your_api_key"

  # Windows PowerShell
  setx GEMINI_API_KEY "your_api_key"
  ```
- **Optional / 可选**：`HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY`（网络代理），`PREDICTOR_PERSONA_PATH`（自定义画像文件路径），`PREDICTOR_PREFS_PATH`（偏好文件路径）

---

## Quick Start / 安装与卸载

### Option 1: Prebuilt GitHub Release (Recommended, Zero Build / 推荐：免编译预构建包)

The release archive (`next-prompt-predictor-v0.5.0.zip`) bundles self-contained `bin/server.cjs` and `dist/app.html` with zero `node_modules` required — no `git clone`, `npm install`, or build step needed.

**Windows PowerShell:**
```powershell
$zip = "$env:TEMP\next-prompt-predictor-v0.5.0.zip"
Invoke-WebRequest "https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/download/v0.5.0/next-prompt-predictor-v0.5.0.zip" -OutFile $zip
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
Expand-Archive $zip "$env:USERPROFILE\.gemini\config\plugins" -Force
```

**macOS / Linux:**
```bash
curl -fL https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/download/v0.5.0/next-prompt-predictor-v0.5.0.zip -o /tmp/next-prompt-predictor-v0.5.0.zip
mkdir -p ~/.gemini/config/plugins
unzip -oq /tmp/next-prompt-predictor-v0.5.0.zip -d ~/.gemini/config/plugins
```

Restart Antigravity (or refresh MCP servers), open any conversation, click **`+`** in the right auxiliary pane, and pick **「下一句预测」**.

### Option 2: Install from Source / 从源码编译安装

```bash
git clone https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor.git
cd antigravity-next-prompt-predictor
npm install
npm run build
npm run install:plugin
```

### Uninstall / 卸载

If installed from Release, remove `~/.gemini/config/plugins/next-prompt-predictor` (optionally also `~/.gemini/antigravity/plugin_data/next-prompt-predictor` to clear custom persona & keypad prefs). If installed from source:

```bash
npm run uninstall:plugin
# Also remove your saved custom persona prompt and UI prefs:
node scripts/install-plugin.mjs --uninstall --purge-data
```

---

## Persona Examples / 自定义画像模板

- Default Chinese pragmatic engineer profile: `config/persona_prompt.md`
- Strict engineering review profile (ZH): `examples/persona_zh_strict.md`
- Pragmatic engineer profile (EN): `examples/persona_en_pragmatic.md`

On first run, the default template is copied to `${PLUGIN_DATA}/persona_prompt.md` so your edits survive plugin upgrades. Untouched stock default templates (`v0.2.0` / `v0.3.0` / `v0.4.1` / `v0.4.4`) auto-upgrade to `v0.5.0`.

---

## Keyboard Shortcuts / 快捷键

| Shortcut | Action |
| --- | --- |
| `Tab` / `Shift+Tab` | Cycle through the 3–4 predicted prompts and fill the editable box |
| `Alt+1` – `Alt+4` | Immediately select candidate `#1–#4` into the editable box |
| `Alt+Shift+1` – `Alt+Shift+4` | One-step send candidate `#1–#4` (falls back safely under anti-cross-talk guard) |
| `Alt+Enter` | Expand short keyword (`≤25` chars) or polish long draft (`>25` chars / multiline) |
| `Ctrl+Enter` / `Cmd+Enter` | Send directly to the bound conversation via `app.sendMessage()` |

---

## Testing / 测试验证

```bash
# Offline deterministic suite (no API key or personal history required):
npm test

# Optional live smoke test against local brain/ and GEMINI_API_KEY:
npm run test:live
```

---

## Compatibility & Host Boundary / 宿主兼容边界说明

- **Local transcript integration / 本地轨迹只读适配**：Google Antigravity currently does not expose a public plugin API for reading recent conversation turns. To provide zero-copy context prediction without polling or cloud sync, this plugin reads Antigravity's local JSONL trajectory (`~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`, filtering `step_index > 0` `/btw` branches and `SYSTEM_MESSAGE` subagent records) **strictly read-only** and queries the local loopback `ConversationService`.
- **Host upgrade risk & graceful degradation / 宿主升级兼容与降级保障**：If a future Antigravity desktop update changes its local log schema or loopback RPC contract, automatic turn prediction may require a plugin update. Even if transcript parsing or a preview Gemini model name changes, the plugin degrades cleanly: Gemini requests cascade through fallback models on `404`/`429`/`503`, while **draft keyword expansion** and the **6-key quick-phrase keypad** remain independently usable.

---

## Architecture / 目录结构

- `src/memory.mjs` — Private local Few-Shot style memory (`${PLUGIN_DATA}/style_memory.jsonl`), similarity retrieval, outcome classification & local hit-rate stats
- `src/prefs.mjs` — Persisted `${PLUGIN_DATA}/ui_prefs.json` (model, thinking depth, elastic length mode & 6-key quick phrases)
- `src/persona.mjs` — Upgrade-safe persona path resolution & untouched stock template auto-upgrade
- `src/transcript.mjs` — Tail-first JSONL reader, `<ai_closing_hook>` extraction, zero-leak execution signals, stratified `userStyleSamples` & summary caching
- `src/conversations.mjs` — `ConversationService.ListConversations` loopback RPC + `/btw` filter
- `src/gemini.mjs` — Interactions API `2026-05-20`, thinking-level clamping, tiered fallback, elastic length modes, dual-mode draft expand/polish & passive memory feedback
- `src/core.mjs` — Public barrel re-export
- `src/server.mjs` — MCP App stdio server (`open_panel` + app-only `app_poll_state` / `app_predict_next` / `app_save_prefs` / `app_record_feedback`)
- `src/ui/` — Vanilla JS + `@modelcontextprotocol/ext-apps/app-with-deps` single-file UI with 3-tier length selector, one-click card send, shortcuts & `Alt+click` keypad append
- `scripts/` — `build-ui.mjs` (callback replace + `vm.Script` gate), `build-server.mjs`, `install-plugin.mjs`
- `plugin/` — `plugin.json`, `mcp_config.json` (`${PLUGIN_ROOT}` / `${PLUGIN_DATA}`), `assets/logo.svg`

---

## License

[MIT](./LICENSE)
