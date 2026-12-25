# Antigravity Next Prompt Predictor (`next-prompt-predictor`)

[![Tests](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/actions/workflows/tests.yml/badge.svg)](https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor/actions/workflows/tests.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

> An `aux_pane` **MCP App** plugin for Google Antigravity that predicts **3 persona-guided next user prompts** (`confirm_advance`, `challenge_evidence`, `correct_scope`), with `Tab` cycling, editable input, anti-cross-talk direct send (`app.sendMessage()`), and zero background polling.
>
> 为 Google Antigravity 打造的右侧边栏 **MCP App** 下一句预测插件：默认打开即锁定当前顶层主对话，按你自己的沟通画像预测 3 条短平快、去 AI 味的候选下一句，支持 `Tab` 循环填入、`Ctrl+Enter` 防串台直发与一键复制，关闭面板即零消耗。

---

## Features / 核心特性

- **Persona-driven 3-slot prediction / 画像驱动的 3 槽位预测**
  - `confirm_advance`（确认 / 推进下一步）
  - `challenge_evidence`（挑刺 / 追问证据或边界）
  - `correct_scope`（纠偏 / 收束范围）
  - Customize `${PLUGIN_DATA}/persona_prompt.md` live via the in-panel button — edits apply on the next generation without restarting Antigravity, and survive plugin upgrades.
- **Lock-on binding & anti-cross-talk / 打开即锁定与防串台保护**
  - Filters out `/btw` side questions (`step_index > 0`) and `SYSTEM_MESSAGE` subagent trajectories.
  - Sorts conversations by real human/assistant dialogue timestamps (ignores silent background tool output).
  - Defaults to locked mode (`followLatest = false`). Switching to preview another conversation disables direct send (`app.sendMessage()`) and shows a safe one-click **Copy** prompt plus an explicit **Set as this window** rebind button.
- **Zero background quota burn / 零后台消耗**
  - No server-side timers or file watchers. Only the open, visible sidebar polls lightweight `step_index` every 2.5 s and triggers one `gemini-3.1-flash-lite-preview` (`v1beta`) call when a new final `PLANNER_RESPONSE` finishes (or on manual refresh).
  - Results are cached per `(conversationId, anchorStep, personaMtime)`.
- **Strict privacy trimming / 最小隐私裁剪**
  - Reads transcripts from the tail backwards (`256 KB` → `1 MB` → full file fallback) so multi-MB histories stay fast.
  - Extracts only the latest **5 turns** of plain-text user requests + final assistant replies. Tool call args, terminal output, file contents, `thinking`, and system blocks never leave your machine.
  - Single messages are auto-truncated (head + tail). API key is sent via `x-goog-api-key` header and scrubbed from all logs and errors alongside proxy credentials.
- **Flicker-free sandboxed UI / 零闪烁单文件前端**
  - Bundled into a single self-contained HTML file (`default-src 'none'` CSP compatible, no external scripts/styles).
  - App-only tools omit `resourceUri` to prevent host `WebContentsView` remount flicker.
  - In-place DOM updates preserve card nodes, CSS animations, and open `<select>` menus across polling cycles.

---

## Requirements / 环境要求

- Node.js `>= 20` (tested on Node `22.x`)
- Google Antigravity desktop app (with MCP Apps `aux_pane` support)
- Environment variable `GEMINI_API_KEY` (read at runtime from process env; on Windows falls back to read-only `HKCU\Environment` if the host process snapshot missed it)
- Optional proxy variables: `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` (2 s fast-fail on local proxy `CONNECT` handshake with automatic direct fallback; supports authenticated proxy URLs; Windows also checks WinINET settings)

---

## Quick Start / 安装与卸载

```bash
git clone https://github.com/MAHONGHAO1/antigravity-next-prompt-predictor.git
cd antigravity-next-prompt-predictor
npm install
npm run build
npm run install:plugin
```

Then open any conversation in Antigravity, click **`+`** in the right auxiliary pane, and pick **「下一句预测」**.

### Uninstall / 卸载

```bash
npm run uninstall:plugin
# Also remove your saved custom persona prompt:
node scripts/install-plugin.mjs --uninstall --purge-data
```

---

## Persona Examples / 自定义画像模板

- Default Chinese pragmatic engineer profile: `config/persona_prompt.md`
- Strict engineering review profile (ZH): `examples/persona_zh_strict.md`
- Pragmatic engineer profile (EN): `examples/persona_en_pragmatic.md`

On first run, the server copies the default template to `${PLUGIN_DATA}/persona_prompt.md` (typically `~/.gemini/antigravity/plugin_data/next-prompt-predictor/persona_prompt.md`). Set `PREDICTOR_PERSONA_PATH` if you prefer storing your persona file elsewhere.

---

## Keyboard Shortcuts / 快捷键

| Shortcut | Action |
| --- | --- |
| `Tab` / `Shift+Tab` | Cycle through the 3 predicted prompts and fill the editable box |
| `Ctrl+Enter` / `Cmd+Enter` | Send directly to the bound conversation via `app.sendMessage()` |

---

## Testing / 测试验证

```bash
# Offline deterministic suite (no API key or personal history required):
# - Privacy trimming, tail-chunk reader, half-turn handling, redaction, NO_PROXY
# - Fixture /btw & subagent filtering + dialogue timestamp sorting
# - Persona bootstrap & upgrade preservation
# - MCP stdio handshake, tool-name <=64 chars, APP_ONLY resourceUri guard
# - Clean-room scan (zero personal paths/UUIDs)
# - Real headless Chrome/Edge sandboxed srcdoc OOPIF iframe E2E
npm test

# Optional live smoke test against local brain/ and GEMINI_API_KEY:
npm run test:live
```

---

## Architecture / 目录结构

- `src/persona.mjs` — Upgrade-safe persona path resolution & first-run template bootstrap
- `src/transcript.mjs` — Tail-first JSONL reader, 5-turn privacy trimmer & half-turn marker
- `src/conversations.mjs` — `ConversationService.ListConversations` loopback RPC + `/btw` filter
- `src/gemini.mjs` — `NO_PROXY`, 2 s proxy fast-fail, `x-goog-api-key` call, secret scrubbing & cache
- `src/core.mjs` — Public barrel re-export
- `src/server.mjs` — MCP App stdio server (`open_panel` + app-only `app_poll_state` / `app_predict_next`)
- `src/ui/` — Vanilla JS + `@modelcontextprotocol/ext-apps/app-with-deps` single-file UI
- `scripts/` — `build-ui.mjs` (callback replace + `vm.Script` gate), `build-server.mjs`, `install-plugin.mjs`
- `plugin/` — `plugin.json`, `mcp_config.json` (`${PLUGIN_ROOT}` / `${PLUGIN_DATA}`), `assets/logo.svg`

---

## MCP App Implementation Notes / 开发避坑备忘

1. **64-character tool name cap**: Antigravity namespaces plugin tools as `mcp_<plugin>_<server>_<tool>` and rejects names exceeding 64 chars. Keep server keys and tool names short (e.g., `app` + `open_panel`).
2. **Never put `resourceUri` on app-only polling tools**: Returning a tool that declares `resourceUri` signals the host to re-render the view, causing `WebContentsView` destroy/remount flicker. Keep `APP_ONLY` tools at `_meta: { ui: { visibility: ["app"] } }`.
3. **Avoid `String.prototype.replace` string substitution for bundled JS**: Minified Zod v4 regex templates contain `` $` ``, which gets expanded into the entire preceding HTML document. Always pass a replacer callback `() => ...` and gate builds with `node:vm` `new vm.Script(...)`.
4. **Filter `/btw` side questions via `step_index === 0`**: Side-question trajectories inherit their parent's fork `step_index > 0` on line 1, while subagents start with `SYSTEM` / `SYSTEM_MESSAGE`.

---

## License

[MIT](./LICENSE)
