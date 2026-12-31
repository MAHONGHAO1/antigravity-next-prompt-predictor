# Antigravity Next Prompt Predictor (`next-prompt-predictor`)

[![Tests](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/actions/workflows/tests.yml/badge.svg)](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/actions/workflows/tests.yml)
[![Release](https://img.shields.io/github/v/release/MAHONGHAO1/antigravity-next-prompt-predictor)](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

A right-sidebar **MCP App** (`aux_pane`) for Google Antigravity (`v0.7.0`). As soon as the assistant finishes a turn, it flags open loops locally in `0ms`, drafts 3–4 follow-ups in your voice (`2.45s–2.53s` fast track, `0ms` on cache hit), lets you micro-steer any draft in `1.36s–1.84s`, and routes around cooling models automatically. ([变更记录 / Changelog](CHANGELOG.md))

Google Antigravity 右侧边栏下一句预测插件（`v0.7.0`）：AI 每说完一轮，`0ms` 本地先标报错、未跑测和待拍板（点改动文件名可侧栏 `fileView` 直开）；`2.45s～2.53s` 先出 3～4 条快轨接话；输入框自带 5 键 `1.36s～1.84s` 定向微调；模型超时自动熔断绕行；还能从改写记录里提炼习惯规则，原子追加到私有画像。

---

## Live Benchmarks & Routing (v0.7.0) / v0.7.0 实测数据与路由

Automatic turn predictions run `fast` and `deep` tracks in parallel by default (`⚡ 极速双轨`, saved in `ui_prefs.json`), backed by `0ms` local open-loop rules and adaptive circuit-breaker routing:

| Capability | Engine & Policy | Live Measured* | What It Does |
| --- | --- | --- | --- |
| **0ms Open-Loop Radar** (`顶部闭环雷达条`) | Local deterministic rules + read-only Git | **`0ms`** | Flags errors, untested edits, pending tasks, or open questions on first paint; click edited filename for sidebar `fileView`; optionally refined after prediction |
| **1s Micro-Steer** (`app_steer_prompt`) | `gemini-3.5-flash-lite` (`minimal`) | **`1.36s – 1.84s`** | 5 actions (`更严` / `缩一半` / `补验收` / `拆要点` / `唱反调`) + 5-step undo; hidden when empty (`70 chars → 18–26 chars` live) |
| **Fast Track** (`快轨初稿`) | `gemini-3.5-flash-lite` (`minimal`) | **`2.45s – 2.53s`** (`0ms` cache hit) | First-paint follow-ups ready before you start typing |
| **Deep Track + Circuit Breaker** (`熔断路由`) | Gemini 4 (`medium`) + `3m` / `10m` / `15m` cooldown | **`25.86s` → `13.47s`** (**-12.4s**) | Turn 1: `gemini-4-neon` timeout fallback to `gemini-4-hydrogen` (`25.86s`); Turn 2: skips cooling primary straight to `gemini-4-hydrogen` (**`13.47s`**, **12.4s saved**) |
| **Taste Distillation** (`记忆画像自蒸馏`) | Selected model + 2-gram dedup (`>= 0.72`) | Unlocks at **8 entries** | Compares edited/self-written samples against `persona_prompt.md`, proposes 2–4 rules, atomically appends checked rules without overwriting your profile |

<sub>*Measured with `npm run test:live` against a live multi-turn session and the installed `v0.7.0` server: `fast` `2449ms` / `2528ms` (`0ms` cache hit), `app_steer_prompt` `1359ms` (`70字 → 18字`) and core `steerPromptText` `1836ms` (`70字 → 26字`), `deep` turn 1 timeout fallback `25855ms` (`gemini-4-neon` → `gemini-4-hydrogen`) → turn 2 circuit bypass `13465ms` (`circuitBypassed=true`, **12.4s faster**). Actual latency varies with network route and API load.</sub>

- **Idle → silent upgrade**: If you haven't touched the sidebar yet, deep cards swap in automatically with zero clicks.
- **Hovering or typing → locked, no mis-clicks**: Once you hover a card, focus the input, or press a shortcut, current cards freeze and a top banner (**「切换深度版」**) lets you apply or dismiss the deep result on demand without touching your draft.
- **Adaptive cooldown**: When a model times out or hits `408`/`429`/`5xx`/`404`, subsequent calls route straight to a healthy model during cooldown (`3m` / `10m` / `15m`) instead of burning another 15s timeout.
- Manual **「换一批」**, draft expansion, and draft polishing stay single-track on your selected strong model.

---

## What's New in v0.7.0 / v0.7.0 新增能力

- **0ms 顶部闭环雷达条 + 侧栏 `fileView` 直开 (`0ms` Local Open-Loop Radar)**
  - Runs deterministically on every `app_poll_state` with zero API cost, showing one compact strip above the cards: **`⚠ 有报错`**, **`⚠ 未跑测`** (only after a turn finishes — mid-turn edits stay neutral **`✓ 已改动`**), **`⚡ 待闭环`**, **`⚡ 待拍板`**, **`✓ 已验证`**, or **`⚡ 待推送`**. Prediction results can optionally refine the one-liner without ever downgrading a local hard `warn`.
  - When recent tool calls edited a file, a sanitized relative filename button (`file ↗`) appears on the right so you can open it directly in Antigravity's sidebar via `fileView`. `.env`, keys, and credential files are filtered out; raw file URIs are never sent to Gemini.
- **1 秒定向微调条 (`app_steer_prompt`, `1.36s – 1.84s`)**
  - Hidden when the input box is empty so it takes zero vertical space. Once text is present, shows **`更严`** (sharper), **`缩一半`** (shorter), **`补验收`** (add verification criteria), **`拆要点`** (2–3 numbered lines), **`唱反调`** (pushback), plus **`↩ 撤回`** (5-step undo stack, cleared on send or empty input).
  - Runs on `gemini-3.5-flash-lite` (`minimal`) with a strict `{"text": "..."}` schema (`1.36s–1.84s` live, `70 chars → 18–26 chars`), works standalone in blank conversations, and cancels stale in-flight rewrites on send, clear, or chat switch.
- **自适应模型熔断路由 (`src/model-health.mjs`)**
  - Bounded 32-entry in-memory LRU per `model::api`: 1st timeout or `408`/`429`/`5xx` → **3m** cooldown; 2+ consecutive failures → **10m**; `404` or Interactions `400` → **15m** (`401`/`403` never mutate existing cooldowns).
  - Cooling endpoints move to the end of the cascade so the next turn jumps straight to a healthy fallback (live: `gemini-4-neon` timeout fallback **`25.86s`** → next turn bypassed straight to `gemini-4-hydrogen` in **`13.47s`**, **-12.4s**). Degraded fallbacks are never cached, same-model protocol fallbacks (`interactions → generateContent`) never trigger false cross-model notices, and manually re-selecting a model clears its cooldown immediately.
- **记忆画像自蒸馏 (`app_distill_persona` + `app_apply_persona_rules`)**
  - Unlocks **`✨ 提炼习惯`** inside the memory drawer at **8+ local entries** (shows a subtle dot when 10+ total entries include 8+ new ones since the last run).
  - Selects up to 24 high-signal samples (`★ pinned > edited > self-written > exact hit` + recency), compares them against `persona_prompt.md`, and proposes **2–4** non-duplicate rules (`2-gram Jaccard >= 0.72` dedup) with short evidence.
  - Check only the rules you want and click **「追加到画像」** to scrub and atomically append them under `## 自动提炼习惯规则（本地记忆蒸馏）` at the end of `persona_prompt.md` — existing private profile text is never overwritten.

---

## Core Features / 核心功能

- **Context-anchored replies & 3 length modes / 紧扣结尾钩子 + 三档字数**
  - Anchors `#1 ★` on the assistant's closing question or proposal (`<ai_closing_hook>`) alongside sanitized execution signals (relative filenames, tool categories, error/pending flags — never file contents or terminal output).
  - Switch length directly in the top bar: **`简洁`** (decisive 6–40 ZH char approvals), **`自适应`** (default elastic mix), or **`深度`** (60–160 ZH chars with 2–3 numbered lines, hard cap 180).
- **Local domain routing & read-only Git summary / 本地领域识别 + 只读 Git 摘要**
  - Detects up to 2 active domains locally (`代码研发` / `开源文档` / `视频内容` / `科研方案`) and injects concise review checklists into `<domain_focus>` — no extra dropdowns or extra API calls.
  - When recent tool calls touch files in a Git repo, runs a read-only `git --no-optional-locks status --porcelain=v1 -b` (`400ms` timeout, `5s` per-repo cache) and sends only a 1-line summary (branch, dirty file count, ahead/behind) — never raw paths, filenames, or code diffs.
- **Pinnable local style memory / 本机私有记忆抽屉与钉选**
  - Automatically logs up to 60 secret-scrubbed `AI closing → your reply` pairs in local `style_memory.jsonl`, retrieving 3–4 relevant examples per turn via 2-gram similarity, Chinese/English concept synonyms, domain/scene match, and pinned weighting.
  - Click the status-bar **「记忆」** pill to toggle **⚡ 极速双轨**, pin up to 12 golden examples (`📌`, exempt from 60-entry rolling pruning), delete noisy entries (`✕`), run **✨ 提炼习惯**, and check your recent 20-turn hit rate.
- **Short-draft expand & long-draft polish / 短词扩写 + 长口语润色**
  - Short keywords (`≤25` chars) trigger **「按草稿扩写」**; longer voice-to-text or multi-line notes (`>25` chars) auto-switch to **「专业润色」**, turning rough thoughts into 4 ready-to-send options — works even on empty/new conversations.
- **One-click card send & 6-key keypad / 卡片一键直发 + 6 键常用语**
  - Each card has a **「⚡直发」** button (hidden automatically when anti-cross-talk guard is active) plus `Alt+1~4` and `Alt+Shift+1~4` shortcuts.
  - Bottom `3 × 2` keypad defaults to `确认开工`, `继续`, `说人话`, `自查 Review`, `你实测了吗`, `先拷问方案`: **left-click sends**, **right-click / `Shift+click` fills**, and **`Alt+click` appends** to your current draft.
- **Gemini 4 + automatic fallback / 强模型优先与自动降级**
  - Default model: `gemini-4-hydrogen` (`thinking_level: medium`) via `/v1beta/interactions` (`store: false`, `Api-Revision: 2026-05-20`), with automatic fallback to `generateContent` and a strong-first model cascade (`4 Carbon` / `4 Neon` / `4 Argon` / `4 Hydrogen` / `3.8 Flash` → `Flash-Lite 3.5` → `Flash-Lite 3.1`).
  - Supports `minimal` / `low` / `medium` / `high` thinking levels (auto-clamped to each model's valid range), dynamic output token budgets (`1024`–`8192`), and request-sequence preemption so rapid model or chat switches never overwrite newer results.
- **Safe binding, zero idle burn & strict privacy / 防串台、零后台消耗与隐私边界**
  - Filters out `/btw` side threads (`step_index > 0`), `SYSTEM_MESSAGE` subagent trajectories, and intermediate background-wait chatter.
  - Locks to the active conversation on open (`followLatest = false`). Previewing another conversation disables direct send and offers safe copy + **「设为本窗口」** rebind.
  - No background timers or file watchers — zero API calls when closed or hidden. Reads transcripts tail-first (`256 KB` → `1 MB` → full fallback, with `512 KB` tail retry for radar), sends API keys via `x-goog-api-key` header, and scrubs keys/proxy credentials from logs, memory, and distilled rules.
  - Single self-contained HTML bundle (`default-src 'none'` CSP safe) with dirty-checked DOM updates so polls never flicker or close open menus.

---

## Requirements, Env & Multi-Machine Sync / 环境配置与多设备同步

- **Requirements:** Node.js `>= 20`, Google Antigravity desktop app

### 1. API Key (Required / 必填)

**Windows PowerShell:**
```powershell
setx GEMINI_API_KEY "your_api_key"
```

**macOS / Linux:**
```bash
export GEMINI_API_KEY="your_api_key"
```

### 2. Multi-Machine Sync via `PREDICTOR_DATA_DIR` (Optional / 多设备同步目录)

Point `PREDICTOR_DATA_DIR` at any synced folder (OneDrive, iCloud Drive, Dropbox, or a private Git repo) to store and sync all three user files together across machines:
- `persona_prompt.md` — custom communication profile (including distilled rules)
- `ui_prefs.json` — model, thinking depth, length mode, dual-track toggle, last distillation timestamp, and 6-key keypad
- `style_memory.jsonl` — private Few-Shot history and pinned samples

**Windows PowerShell:**
```powershell
setx PREDICTOR_DATA_DIR "$env:USERPROFILE\Sync\next-prompt-predictor"
```

**macOS / Linux:**
```bash
export PREDICTOR_DATA_DIR="$HOME/Sync/next-prompt-predictor"
```

> Single-file overrides (`PREDICTOR_PERSONA_PATH`, `PREDICTOR_PREFS_PATH`, `PREDICTOR_MEMORY_PATH`) still take precedence over `PREDICTOR_DATA_DIR`. Full resolution order: single-file env var → `PREDICTOR_DATA_DIR` → CLI args → `${PLUGIN_DATA}`.

### 3. Proxy (Optional / 代理)

- `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` — outbound proxy configuration for Gemini API requests.

---

## Quick Start / 安装与卸载

### Option 1: Prebuilt GitHub Release (Recommended, Zero Build / 推荐：免编译包)

`next-prompt-predictor-v0.7.0.zip` ships self-contained `bin/server.cjs` and `dist/app.html` with zero `node_modules` required — no `git clone`, `npm install`, or build step needed.

**Windows PowerShell:**
```powershell
$zip = "$env:TEMP\next-prompt-predictor-v0.7.0.zip"
Invoke-WebRequest "https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/download/v0.7.0/next-prompt-predictor-v0.7.0.zip" -OutFile $zip
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
Expand-Archive $zip "$env:USERPROFILE\.gemini\config\plugins" -Force
```

**macOS / Linux:**
```bash
curl -fL https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/download/v0.7.0/next-prompt-predictor-v0.7.0.zip -o /tmp/next-prompt-predictor-v0.7.0.zip
mkdir -p ~/.gemini/config/plugins
unzip -oq /tmp/next-prompt-predictor-v0.7.0.zip -d ~/.gemini/config/plugins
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

If installed from Release, remove `~/.gemini/config/plugins/next-prompt-predictor` (and optionally `~/.gemini/antigravity/plugin_data/next-prompt-predictor` to clear custom persona, memory, and prefs). If installed from source:

```bash
npm run uninstall:plugin
# Also remove saved persona prompt, memory, and UI prefs:
node scripts/install-plugin.mjs --uninstall --purge-data
```

---

## Persona Examples / 自定义画像模板

- Default Chinese pragmatic engineer profile: `config/persona_prompt.md`
- Strict engineering review profile (ZH): `examples/persona_zh_strict.md`
- Pragmatic engineer profile (EN): `examples/persona_en_pragmatic.md`

On first run, the default template is copied to `${PLUGIN_DATA}/persona_prompt.md` (or `$PREDICTOR_DATA_DIR/persona_prompt.md`) so your edits survive plugin upgrades. Untouched stock templates (`v0.2.0` / `v0.3.0` / `v0.4.1` / `v0.4.4`) auto-upgrade to `v0.5.0`; custom edits are never overwritten. Rules accepted from **「✨ 提炼习惯」** are appended safely to the bottom section without altering your existing text.

---

## Keyboard Shortcuts / 快捷键

| Shortcut | Action |
| --- | --- |
| `Tab` / `Shift+Tab` | Cycle through the 3–4 predicted prompts and fill the editor |
| `Alt+1` – `Alt+4` | Select candidate `#1–#4` into the editor |
| `Alt+Shift+1` – `Alt+Shift+4` | One-step send candidate `#1–#4` (falls back safely under anti-cross-talk guard) |
| `Alt+Enter` | Expand short keyword (`≤25` chars) or polish long draft (`>25` chars / multiline) |
| `Ctrl+Enter` / `Cmd+Enter` | Send directly to the bound conversation via `app.sendMessage()` |

---

## Testing / 测试验证

```bash
# Offline deterministic + headless Chrome E2E suite (no API key or personal history required):
npm test

# Optional live benchmark against local brain/ and GEMINI_API_KEY (fast, deep, and micro-steer):
npm run test:live
```

---

## Compatibility & Host Boundary / 宿主兼容边界说明

- **Local read-only integration / 本地只读适配**：Google Antigravity does not currently expose a public plugin API for reading recent conversation turns. To keep context local with zero cloud sync, this plugin reads `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` **strictly read-only** (filtering `/btw` branches and `SYSTEM_MESSAGE` subagent records), queries the local loopback `ConversationService`, and optionally runs a read-only `git --no-optional-locks status --porcelain=v1 -b` check (`400ms` timeout) for a 1-line branch/dirty summary.
- **Host upgrade fallback / 宿主升级降级保障**：If a future Antigravity update changes its local log format or loopback RPC contract, automatic turn prediction may need a plugin update. Even if transcript parsing, Git probing, or a preview Gemini model name changes, the plugin degrades cleanly: Gemini requests bypass cooling endpoints and fall back across healthy models, while **micro-steer**, **draft expansion / polishing**, and the **6-key quick-phrase keypad** keep working independently.

---

## Architecture / 目录结构

- `src/model-health.mjs` — Bounded 32-entry in-memory `model::api` circuit breaker (`3m` / `10m` / `15m` tiered cooldowns, healthy-first cascade reordering, manual cooldown reset)
- `src/context-intel.mjs` — Local multi-domain detector (`engineering` / `oss_docs` / `media_content` / `research_plan`), read-only Git status inspector (`400ms` timeout, `5s` cache), and `0ms` local open-loop radar builder with sensitive-file filtering
- `src/memory.mjs` — Private local Few-Shot memory (`style_memory.jsonl`), pin/delete management (up to 12 pinned exempt from 60-entry pruning), hybrid retrieval, hit-rate stats, and high-signal sample selection for taste distillation
- `src/prefs.mjs` — Persisted `ui_prefs.json` (model, thinking level, length mode, `dualTrack` toggle, `lastDistilledAt`, 6-key quick phrases) with `PREDICTOR_DATA_DIR` resolution
- `src/persona.mjs` — Upgrade-safe persona path resolution (`PREDICTOR_DATA_DIR`), stock template auto-upgrade, 2-gram rule deduplication (`filterNovelPersonaRules`), and atomic append (`appendPersonaRules`)
- `src/transcript.mjs` — Tail-first JSONL reader, `<ai_closing_hook>` extraction, sanitized execution signals, verification command detection, `512 KB` radar tail retry, and summary caching
- `src/conversations.mjs` — `ConversationService.ListConversations` loopback RPC and `/btw` filter
- `src/gemini.mjs` — Interactions API `2026-05-20`, fast/deep dual-track runner (`FAST_TRACK_MODEL`), circuit-breaker cascade execution, `steerPromptText` (`1.36s–1.84s` micro-steer), `distillPersonaSuggestions`, elastic length modes, and draft expand/polish
- `src/core.mjs` — Public barrel re-export
- `src/server.mjs` — MCP App stdio server exposing **9 tools**: `open_panel` (`model`, `app`) + 8 `APP_ONLY` tools (`app_poll_state`, `app_predict_next`, `app_save_prefs`, `app_record_feedback`, `app_manage_memory`, `app_steer_prompt`, `app_distill_persona`, `app_apply_persona_rules`)
- `src/ui/` — Vanilla JS + `@modelcontextprotocol/ext-apps/app-with-deps` single-file UI with `0ms` open-loop radar + `fileView` preview, 1-row 5-chip micro-steer bar + 5-step undo, dual-track silent upgrade & interaction lock, memory drawer with Taste Distillation checklist, and 6-key keypad
- `scripts/` — `build-ui.mjs` (callback replace + `vm.Script` gate), `build-server.mjs`, `install-plugin.mjs`
- `plugin/` — `plugin.json`, `mcp_config.json` (`${PLUGIN_ROOT}` / `${PLUGIN_DATA}`), `README.md`, `assets/logo.svg`

---

## License

[MIT](./LICENSE)
