# Antigravity Next Prompt Predictor (`next-prompt-predictor`)

[![Tests](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/actions/workflows/tests.yml/badge.svg)](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/actions/workflows/tests.yml)
[![Release](https://img.shields.io/github/v/release/MAHONGHAO1/antigravity-next-prompt-predictor)](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

A right-sidebar **MCP App** (`aux_pane`) for Google Antigravity (`v0.7.1`). As soon as the assistant finishes a turn, it flags real open loops locally in `0ms` (staying hidden at `0px` when everything is clean), drafts 3–4 follow-ups in your voice (`2.23s` fast track, `19.30s` direct `gemini-4-neon` deep track, `3ms` on cache hit), expands a 5-key micro-steer strip only when you actively edit (`1.33s`), routes around cooling models automatically, and caps local distilled persona rules at 12 with manual pruning. ([变更记录 / Changelog](CHANGELOG.md))

Google Antigravity 右侧边栏下一句预测插件（`v0.7.1`）：AI 每说完一轮，`0ms` 本地雷达只在尾端未恢复报错、代码改后未跑测等真事时亮条，平时 `0px` 隐身把 4 张候选卡完整还给首屏；`2.23s` 先出 3～4 条快轨接话；输入框主动聚焦/选卡/打字时才展开 5 键 `1.33s` 定向微调；旗舰深思模型放宽至 `22s` 预算减少误熔断；记忆抽屉支持 12 条硬上限的人工代谢管理，绝不碰手写主画像。

---

## Live Benchmarks & Routing (v0.7.1) / v0.7.1 实测数据与路由

Automatic turn predictions run `fast` and `deep` tracks in parallel by default (`⚡ 极速双轨`, saved in `ui_prefs.json`), backed by `0ms` high-SNR local open-loop rules and tiered per-model timeout + circuit-breaker routing:

| Capability | Engine & Policy | Live Measured* | What It Does |
| --- | --- | --- | --- |
| **0ms Open-Loop Radar** (`顶部闭环雷达条`) | Local deterministic rules + read-only Git | **`0ms`** (`0px` idle) | Surfaces only unresolved tail errors, untested code/config edits (exempting pure docs & `scratch/`), pending steps, verified edits, or unpushed commits; click code filename (`↗` never clipped) for sidebar `fileView` |
| **1s Micro-Steer** (`app_steer_prompt`) | `gemini-3.5-flash-lite` (`minimal`) | **`1.33s`** (`1329ms`) | On-demand (`0px` idle, expands only on focus/card-pick/typing): 5 actions (`更严` / `缩一半` / `补验收` / `拆要点` / `唱反调`) + 5-step undo (`70 chars → 27 chars` live) |
| **Fast Track** (`快轨初稿`) | `gemini-3.5-flash-lite` (`minimal`) | **`2.23s`** (`2233ms`) | First-paint follow-ups ready before you start typing |
| **Deep Track + Per-Model Timeout & Circuit Breaker** (`深轨 + 分模型超时与熔断`) | Gemini 4 (`medium`: `22s` for `4 Neon`/`4 Carbon`, `15s` others) + `3m` / `10m` / `15m` cooldown | **`19.30s`** direct (`3ms` cache hit) | Under the `22s` budget, `gemini-4-neon` succeeds directly (`fallback=false`, `circuitBypassed=false`) instead of false-timing out at 15s (`v0.7.0`: `25.86s` timeout fallback → `13.47s` circuit bypass) |
| **Taste Distillation + 12-Rule Cap** (`画像自蒸馏与人工代谢`) | Selected model + 2-gram dedup (`>= 0.72`) + hard 12-rule cap | Unlocks at **8 entries** | Keeps the tail distilled section intact during distillation, adds read-only `overlapHint`, rejects writes past `12/12` (no silent eviction), and lets you delete old distilled rules in the **「已提炼 N/12」** tab |

<sub>*Measured with `npm run test:live` against a live multi-turn session and the installed `v0.7.1` server: `fast` `2233ms` (`gemini-3.5-flash-lite`, `minimal`), `deep` `19298ms` (`gemini-4-neon`, `medium`, direct hit `fallback=false`, `circuitBypassed=false`, turn-2 cache hit `3ms`), `app_steer_prompt` `1329ms` (`70字 → 27字`). Actual latency varies with network route and API load.</sub>

- **Idle → silent upgrade**: If you haven't touched the sidebar yet, deep cards swap in automatically with zero clicks.
- **Hovering or typing → locked, no mis-clicks**: Once you hover a card, focus the input, or press a shortcut, current cards freeze and a top banner (**「切换深度版」**) lets you apply or dismiss the deep result on demand without touching your draft.
- **Per-model timeout & adaptive cooldown**: `gemini-4-neon` and `gemini-4-carbon` get a `22s` `medium` budget (`15s` `low`, `28s` `high`) plus same-model `generateContent` fallback for `4-neon` to eliminate false 15s cutoffs; other models keep `15s` fast failover, and repeated failures enter `3m` / `10m` / `15m` cooldown so subsequent turns route straight to a healthy model.
- Manual **「换一批」**, draft expansion, and draft polishing stay single-track on your selected strong model.

---

## What's New in v0.7.1 / v0.7.1 更新要点

- **雷达精准降噪与首屏复原 (`src/transcript.mjs`, `src/context-intel.mjs`, `src/ui/`)**
  - **仅报尾端未恢复报错**：中间步骤报错但后续波次已恢复或重新跑测通过，不再残留 `⚠ 有报错`。
  - **纯文档与临时目录豁免**：只改 `.md` / `.txt` / 静态资源或对话 `scratch/` 临时脚本不再误报 `⚠ 未跑测`；若先跑过测试又修改了代码/配置文件，自动重置验证标记（`ranVerifyCommand = false`），避免旧绿灯误报 `✓ 已验证`。
  - **平时 `0px` 隐身 + 文件直开 `↗` 防截断**：去掉宽泛的 `待拍板` / `已改动` 常驻提示，无真事时雷达彻底隐藏，把 4 张候选卡完整还给首屏；右侧文件按钮优先挑代码/配置文件，且固定右侧 `↗` 箭头，长路径只截断文件名本身。
- **微调栏真·按需展开 + 状态栏精简短文案 (`src/ui/app.mjs`, `src/ui/index.html`)**
  - 微调条常态保持 `0px` 隐身（即使面板刚打开并预填默认草稿也不占高度），仅在主动聚焦输入框、选卡、开始打字或存在微调在途/撤回栈时展开。
  - 正常绑定本对话时状态栏省略冗余「已绑定本对话」，仅显示紧凑短文案（如 `基于 step #271 · 4 Hydrogen`），`380px` 窄屏下零截断；非默认状态（`预览其他对话` / `自动跟随` / `专业润色` / `草稿扩写`）仍按需标出。
- **旗舰深思模型 `22s` 分模型预算与 `4-neon` 同模型备选 (`src/gemini.mjs`)**
  - 为 `gemini-4-neon` / `gemini-4-carbon` 单独放宽超时预算（`low 15s` / `medium 22s` / `high 28s`），常规模型保持 `15s` 快速熔断，消除 15s 线误熔断（实测 `gemini-4-neon` `19.30s` 首轮直出成功、`fallback=false`）。
  - 为 `gemini-4-neon` 补齐同模型 `generateContent` 备选（`interactions → generateContent → 4-hydrogen → ...`），协议切换不再误报跨模型降级。
- **记忆过滤与命中率纠偏 (`src/memory.mjs`, `src/gemini.mjs`, `src/server.mjs`)**
  - 统一剥离开头 `@[Quote] ` 引用前缀（支持嵌套重复），过滤纯斜杠命令（如 `/clear`）与外部粘贴配置样板，避免脏样本污染 `style_memory.jsonl`。
  - 底部 6 键常用语键盘直发或原词填入直发（未修改、未钉选）跳过写入 `self_written`，不再拉低命中率。
  - 短确认句（如 `拖进去了。`、`Proceed!`、`按方案 B 落地`）精准归入 `edited_hit`，并通过首分句限定与否定极性校验（排除 `要不要` / `是不是` 等正反问句）防止 `不行！`、`不要改`、`no.`、`stop` 等反义短回复误判命中。
- **画像自蒸馏防截断与 12 条硬上限人工代谢 (`src/persona.mjs`, `src/gemini.mjs`, `src/server.mjs`, `src/ui/`)**
  - 蒸馏拼装上下文时优先完整保留末尾蒸馏小节，超长画像仅折叠手写正文中间段落，防止长画像（>4000 字）截断既有蒸馏规则导致重复提炼。
  - 新增第 10 个工具 **`app_manage_persona_rules`**（`APP_ONLY`，支持 `list` / `delete`），记忆抽屉新增 **「已提炼 N/12」** 页签：仅删末尾 `## 自动提炼习惯规则（本地记忆蒸馏）` 小节内的条目，绝不触碰手写主画像及小节外任何字节（含混合换行符原样保留）。
  - 满 **12 条硬上限** 时拒绝写入并提示人工删旧腾位，绝不静默淘汰；蒸馏模型仅提供可选只读 `overlapHint` 重叠提示，绝不自动改写或删除既有规则。

### Highlights from v0.7.0 / v0.7.0 核心基座

- **0ms 顶部闭环雷达条 + `fileView` 侧栏直开**：本地确定性规则首屏零延迟渲染，过滤 `.env`、密钥等敏感文件，原始路径 URI 绝不进 Prompt。
- **1 秒定向微调条 (`app_steer_prompt`)**：5 个定向改写键（`更严` / `缩一半` / `补验收` / `拆要点` / `唱反调`）+ 5 步 `↩ 撤回`，走 `gemini-3.5-flash-lite` (`minimal`)，空白对话也能独立使用。
- **自适应模型熔断路由 (`src/model-health.mjs`)**：32 条有界 LRU 按 `model::api` 追踪健康度（`3m` / `10m` / `15m` 分级冷却），降级结果不进缓存，手动切回模型立刻清冷却重探。
- **记忆画像自蒸馏 (`app_distill_persona` + `app_apply_persona_rules`)**：满 8 条解锁「✨ 提炼习惯」，精选最多 24 条高信号样本提炼 2～4 条非重复规则，勾选确认后原子追加到 `persona_prompt.md` 末尾专属小节。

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

`next-prompt-predictor-v0.7.1.zip` ships self-contained `bin/server.cjs` and `dist/app.html` with zero `node_modules` required — no `git clone`, `npm install`, or build step needed.

**Windows PowerShell:**
```powershell
$zip = "$env:TEMP\next-prompt-predictor-v0.7.1.zip"
Invoke-WebRequest "https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/download/v0.7.1/next-prompt-predictor-v0.7.1.zip" -OutFile $zip
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
Expand-Archive $zip "$env:USERPROFILE\.gemini\config\plugins" -Force
```

**macOS / Linux:**
```bash
curl -fL https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/releases/download/v0.7.1/next-prompt-predictor-v0.7.1.zip -o /tmp/next-prompt-predictor-v0.7.1.zip
mkdir -p ~/.gemini/config/plugins
unzip -oq /tmp/next-prompt-predictor-v0.7.1.zip -d ~/.gemini/config/plugins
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
- `src/persona.mjs` — Upgrade-safe persona path resolution (`PREDICTOR_DATA_DIR`), stock template auto-upgrade, anti-truncation distillation context builder (`buildPersonaContextForDistill`), 2-gram rule deduplication (`filterNovelPersonaRules`), 12-rule hard-cap atomic append (`appendPersonaRules`), and section-scoped rule listing/deletion (`listDistilledPersonaRules`, `deleteDistilledPersonaRule`)
- `src/transcript.mjs` — Tail-first JSONL reader, `<ai_closing_hook>` extraction, sanitized execution signals (tail-unresolved errors, doc/`scratch/` exemption, post-edit verify reset), verification command detection, `512 KB` radar tail retry, and summary caching
- `src/conversations.mjs` — `ConversationService.ListConversations` loopback RPC and `/btw` filter
- `src/gemini.mjs` — Interactions API `2026-05-20`, fast/deep dual-track runner (`FAST_TRACK_MODEL`), per-model timeout budgets (`22s` `medium` for `4 Neon`/`4 Carbon`, `15s` others), `4-neon` same-model `generateContent` fallback, circuit-breaker cascade execution, `steerPromptText` (`1.33s` micro-steer), `distillPersonaSuggestions` (with read-only `overlapHint`), elastic length modes, and draft expand/polish
- `src/core.mjs` — Public barrel re-export
- `src/server.mjs` — MCP App stdio server exposing **10 tools**: `open_panel` (`model`, `app`) + 9 `APP_ONLY` tools (`app_poll_state`, `app_predict_next`, `app_save_prefs`, `app_record_feedback`, `app_manage_memory`, `app_steer_prompt`, `app_distill_persona`, `app_apply_persona_rules`, `app_manage_persona_rules`)
- `src/ui/` — Vanilla JS + `@modelcontextprotocol/ext-apps/app-with-deps` single-file UI with quiet-by-default `0ms` open-loop radar + `fileView` preview (`↗` pinned), on-demand 1-row 5-chip micro-steer bar + 5-step undo, compact status bar, dual-track silent upgrade & interaction lock, memory drawer with Taste Distillation checklist + **「已提炼 N/12」** manual pruning tab, and 6-key keypad
- `scripts/` — `build-ui.mjs` (callback replace + `vm.Script` gate), `build-server.mjs`, `install-plugin.mjs`
- `plugin/` — `plugin.json`, `mcp_config.json` (`${PLUGIN_ROOT}` / `${PLUGIN_DATA}`), `README.md`, `assets/logo.svg`

---

## License

[MIT](./LICENSE)
