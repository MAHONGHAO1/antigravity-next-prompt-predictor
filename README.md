# Antigravity Next Prompt Predictor (`next-prompt-predictor`)

[![Tests](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/actions/workflows/tests.yml/badge.svg)](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/actions/workflows/tests.yml)
[![Release](https://img.shields.io/github/v/release/MAHONGHAO1/antigravity-next-prompt-predictor)](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

> An `aux_pane` **MCP App** plugin for Google Antigravity (`v0.4.3`) that predicts **3–4 ranked, prompt-engineering-expert next instructions** (`≤60` ZH chars / `≤35` EN words) using **Gemini 4 / Interactions API** with **configurable thinking depth**, **draft keyword expansion**, and a **6-key quick-phrase keypad** (left-click to send, right-click / Shift+click to fill). ([变更记录 / Changelog](CHANGELOG.md))
>
> 为 Google Antigravity 打造的右侧边栏 **MCP App** 下一句预测插件（`v0.4.3`）：默认接入 **Gemini 4 Hydrogen** 与 **Interactions API**（支持 **极简 / 低 / 中 / 高** 四档思考深度与 7 个模型切换、强模型优先自动降级），按**提示词工程专家**风格输出 **3–4 条高杠杆指令**（中文 `18–55` 字、硬上限 `60` 字；英文 `10–32` 词、硬上限 `35` 词）、草稿关键词扩写与底部 **6 键常用语键盘（左键直发 / 右键或 Shift+点击填入）**。

---

## Features / 核心特性

- **Prompt-engineering-expert ranked predictions / 提示词专家级概率排序**
  - Drops rigid category slots in favor of **3–4 high-leverage instructions** (`18–55` Chinese chars, hard cap `60`; `10–32` English words, hard cap `35`; `#1` marked `★`) weaving together concrete target, negative guardrail, verification/output contract, and pacing checkpoints.
  - Automatically classifies the turn (`answer_choice`, `next_unfinished_step`, `verify_or_probe`, `trim_or_redirect`, `wrap_up`), references concrete files/options from the latest turn, and avoids repeating your quick-keypad phrases.
  - Extracts `initialUserGoal` and up to 6 `userStyleSamples` from your recent plain-text turns so predictions match how you actually talk.
- **Draft keyword expansion / 草稿关键词扩写**
  - Type a rough keyword or half-sentence in the input box and click **「按草稿扩写」** to expand it into 4 ready-to-send full prompts in your voice.
- **6-key quick-phrase keypad / 6 键常用语键盘（左键直发 / 右键填入）**
  - Bottom `3 × 2` keypad defaults to: `确认开工`、`继续`、`说人话`、`自查 Review`、`你实测了吗`、`先拷问方案`.
  - **Left-click sends immediately** when safely bound (falls back to fill + copy when anti-cross-talk guard is active). **Right-click or `Shift+click` fills the input box** without sending so you can tweak before sending.
  - Click **「自定义」** to edit labels and phrases inline (persisted to `${PLUGIN_DATA}/ui_prefs.json`, zero `localStorage`).
- **Gemini 4 / Interactions API & thinking depth / 强推理模型与思考深度可调**
  - Supports `/v1beta/interactions` (`store: false`, `Api-Revision: 2026-05-20`) with automatic fallback to `generateContent` and a tiered strong-model-first cascade (`4 Carbon` / `4 Neon` / `Helium` / `4 Hydrogen` → `3 Flash` → `Flash-Lite 3.5` → `Flash-Lite 3.1`) on `429`/`503`/timeout.
  - Default model: `gemini-4-hydrogen` with `thinking_level: medium` (`minimal` / `low` / `medium` / `high` selectable in-panel; persisted in `${PLUGIN_DATA}/ui_prefs.json`).
  - Dynamic `maxOutputTokens` (`800` / `2048` / `4096` / `8192`) and `{ thought: true }` part filtering so deep reasoning never clips JSON output.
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

The release archive (`next-prompt-predictor-v0.4.3.zip`) bundles self-contained `bin/server.cjs` and `dist/app.html` with zero `node_modules` required — no `git clone`, `npm install`, or build step needed.

**Windows PowerShell:**
```powershell
$zip = "$env:TEMP\next-prompt-predictor-v0.4.3.zip"
Invoke-WebRequest "https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/download/v0.4.3/next-prompt-predictor-v0.4.3.zip" -OutFile $zip
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
Expand-Archive $zip "$env:USERPROFILE\.gemini\config\plugins" -Force
```

**macOS / Linux:**
```bash
curl -fL https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/download/v0.4.3/next-prompt-predictor-v0.4.3.zip -o /tmp/next-prompt-predictor-v0.4.3.zip
mkdir -p ~/.gemini/config/plugins
unzip -oq /tmp/next-prompt-predictor-v0.4.3.zip -d ~/.gemini/config/plugins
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

On first run, the default template is copied to `${PLUGIN_DATA}/persona_prompt.md` so your edits survive plugin upgrades. Untouched stock `v0.2.0` default templates auto-upgrade to `v0.3.0`.

---

## Keyboard Shortcuts / 快捷键

| Shortcut | Action |
| --- | --- |
| `Tab` / `Shift+Tab` | Cycle through the 3–4 predicted prompts and fill the editable box |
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

- `src/prefs.mjs` — Persisted `${PLUGIN_DATA}/ui_prefs.json` (model selection & 6-key quick phrases)
- `src/persona.mjs` — Upgrade-safe persona path resolution & legacy v0.2.0 auto-upgrade
- `src/transcript.mjs` — Tail-first JSONL reader, intermediate-chatter drop, tail-heavy latest-turn truncation, `initialUserGoal` & `userStyleSamples`
- `src/conversations.mjs` — `ConversationService.ListConversations` loopback RPC + `/btw` filter
- `src/gemini.mjs` — `NO_PROXY`, staged proxy timeout fix, model 404 fallback, scene-adaptive & draft-expansion prompts, secret scrubbing & cache
- `src/core.mjs` — Public barrel re-export
- `src/server.mjs` — MCP App stdio server (`open_panel` + app-only `app_poll_state` / `app_predict_next` / `app_save_prefs`)
- `src/ui/` — Vanilla JS + `@modelcontextprotocol/ext-apps/app-with-deps` single-file UI with 3×2 quick-phrase keypad & inline editor
- `scripts/` — `build-ui.mjs` (callback replace + `vm.Script` gate), `build-server.mjs`, `install-plugin.mjs`
- `plugin/` — `plugin.json`, `mcp_config.json` (`${PLUGIN_ROOT}` / `${PLUGIN_DATA}`), `assets/logo.svg`

---

## License

[MIT](./LICENSE)
