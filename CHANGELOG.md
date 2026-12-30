# 变更记录 / Changelog

本文件按「新增」「调整与优化」「修复」「移除」四栏记录每个版本的实际变动，未发生的栏目不列出。

## v0.5.0（2026-12-30）

### 新增
- 顶栏新增三档弹性字数开关（`简洁` / `自适应` / `深度`，持久化至 `${PLUGIN_DATA}/ui_prefs.json`）：顺势拍板保持短句直给（`6~40` 字），深度专业指令放宽至 `60~160` 字（硬上限 `180` 字）并支持保留 2～3 行编号短分点。
- 新增本机私有 Few-Shot 自学习记忆模块（`src/memory.mjs` 与 APP_ONLY 工具 `app_record_feedback`）：通过侧边栏发送显式上报 + 主对话推进被动观测双通道，滚动记录最近 60 条脱敏后的真实「`AI 结尾钩子 → 用户回复`」到 `${PLUGIN_DATA}/style_memory.jsonl`，预测时按场景相似度召回 3～4 条并在顶栏显示近 20 轮本地命中率。
- 新增 `<ai_closing_hook>` 结尾钩子提取与零泄露 `<latest_execution_signals>`（仅提取脱敏相对文件名、抽象工具类别与异常/待办状态，严格剥离用户名、盘符与敏感文件名，绝不读取文件内容或终端日志）。
- 新增双模式草稿输入区：短关键词（`<=25` 字）走「按草稿扩写」，长口语/多行草稿（`>25` 字）自动切换为「专业润色」并支持 `Alt+Enter` 触发，且支持在无本地 `transcript.jsonl` 的新/空对话下独立运行。
- 新增每张候选卡片右上角「⚡直发」按钮（防串台保护态自动隐藏）、快捷键 `Alt+1~4`（选卡）与 `Alt+Shift+1~4`（直发），以及底部 6 键常用语 `Alt+单击` 追加到输入框末尾。

### 调整与优化
- 默认沟通画像模板升级为 `v0.5.0` 资深 Owner / 架构师风格，摒弃每条机械复读套话，支持未改动旧默认模板（`v0.2.0` / `v0.3.0` / `v0.4.1` / `v0.4.4`）自动升级，自定义画像绝不覆盖。
- 对齐官方 Gemini 模型与思考深度矩阵（`gemini-4-hydrogen`、`gemini-3.8-flash`、`gemini-4-argon`、`gemini-4-neon`、`gemini-4-carbon`、`gemini-3-flash-preview`、`gemini-3.5-flash-lite`、`gemini-3.1-flash-lite`），Gemini 4 与 `3.8 Flash` 收到 `minimal` 自动夹紧为 `low`。
- 解除风格抽样 `>64` 字与单行限制，改为短决策句 + 多行专业指令分层抽样；为 `inspectTranscriptSummary` 增加 `(path, mtimeMs, size)` 摘要缓存并将自定义 `quickPhrases` 纳入预测缓存键。
- 状态栏显示实际命中的模型短名，悬停提示完整展示 API 类型、思考档、详略模式、记忆召回条数与耗时/缓存命中状态。

### 修复
- 修复 Interactions API `Api-Revision: 2026-05-20` 的 `response_format` 传参格式（按规范包为 `{ type: "text", mime_type: "application/json", schema }`），消除此前每次请求先撞 HTTP 400 的多余 RTT，并修复 `gemini-4-carbon` 遇 Interactions 400 未跳级降级至 `generateContent` 的问题。
- 修复前端生成期间切换模型、思考深度、详略档位或会话被 `predictInFlight` 无声吞掉的竞态问题，引入单调递增请求序号抢占并丢弃过期响应。
- 修复草稿扩写/润色保留原草稿时假高亮第 1 张卡片导致首次按 `Tab` 跳到第 2 张卡的交互缺陷。
- 修复 CONNECT 代理 TLS 握手错误监听与连接销毁、长任务超时导致显式/被动记忆重复记账、跨多轮恢复错配 `aiHook` 及原子写盘 `.tmp` 并发冲突。

### 移除
- 移除非公共 Gemini Developer API 模型名 `gemini-helium`（旧版 `ui_prefs.json` 自动平滑迁移至 `gemini-4-hydrogen`），旧 preview 兜底 `gemini-3.1-flash-lite-preview` 自动映射至稳定版 `gemini-3.1-flash-lite`。

## v0.4.3（2026-12-25）

### 修复
- 迁移旧版默认常用语前先校验原有文本，避免覆盖用户自定义内容；右击填入草稿时自动清除激活卡片高亮。

## v0.4.2（2026-12-25）

### 新增
- 更新底部 6 键常用语默认词组，支持右键或 `Shift+click` 将常用语填入输入框而不直接发送。

## v0.4.1（2026-12-25）

### 调整与优化
- 预测提示词切换为提示词工程专家画像，约束单条长度（中文 `<=60` 字 / 英文 `<=35` 词）。

## v0.4.0（2026-12-25）

### 新增
- 接入 Gemini 4 推理模型、四档可调思考深度（`minimal` / `low` / `medium` / `high`）与 Interactions API。

## v0.3.1（2026-12-25）

### 修复
- 遇到 `503` / `429` 或超时自动按强模型优先顺序降级切换，为 Helium 补上极简思考兼容并优化错误提示。

## v0.3.0（2026-12-25）

### 新增
- 场景自适应预测、草稿关键词扩写、面板内模型切换器与 6 键常用语键盘。

## v0.2.0（2026-12-25）

### 新增
- 首次开源发布 Antigravity 右侧边栏 `aux_pane` 下一句预测 MCP App 插件，配套 GitHub Actions 测试流水线与环境变量说明。
