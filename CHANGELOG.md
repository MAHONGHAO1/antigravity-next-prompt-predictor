# 变更记录 / Changelog

本文件按「新增」「调整与优化」「修复」「移除」四栏记录每个版本的实际变动，未发生的栏目不列出。

## v0.6.1（2026-12-31）

### 修复
- **修复标准键盘 `Alt+Shift+1~4` 快捷键失效（`src/ui/app.mjs`）**：优先从 `e.code`（`Digit1~4` / `Numpad1~4`）解析候选编号，再回退到 `e.key`（含 `!/@/#/$` 映射），解决标准 QWERTY 键盘下 `Shift+1..4` 产出符号导致快捷键不可达的问题。
- **修复草稿扩写/润色与双轨开关被轮询覆盖及保存期竞态（`src/ui/app.mjs`）**：切换模型、思考深度或详略档位时先取消在途预测再保存偏好，并通过 `buildCurrentReadyKey()` 同步 `lastPredictedReadyKey`（同时覆盖草稿扩写/润色与 `#chk-dual-track` 切换），避免 2.5s 自动轮询覆写草稿结果、并发重复请求或在报错后反复自动重试。
- **修复主对话直接回复后残留深度轨与旧横幅（`src/ui/app.mjs`）**：轮询观测到当前会话切入 `running` 或就绪步号清空时，立即取消过期预测并收起 `#upgrade-banner`，防止上一轮深度版结果在新一轮执行中弹出或静默覆盖。
- **统一耗时口径与插件简介（`plugin/plugin.json`、`src/ui/app.mjs`）**：将极速双轨首屏耗时提示与插件简介统一为实测口径 `~2.8s`，精简插件市场描述文案。

### 调整与优化
- **切换档位复用服务端缓存（`src/ui/app.mjs`）**：切换模型、思考深度与详略档位改为 `forceRefresh: false`，在 `自适应 ↔ 深度` 来回切换时直接命中同参数服务端缓存，减少重复请求。
- **记忆抽屉即时联动与偏好保存并发保护（`src/ui/app.mjs`）**：展开记忆抽屉时若收到新的 `memoryStats` 总条数变化自动静默刷新列表；将单布尔 `prefsSaveInFlight` 改为单调序号 + 在途计数，避免连续快速保存偏好时旧响应覆盖新值。
- **内存缓存上限与轮询文件 `stat` 缓存（`src/gemini.mjs`、`src/context-intel.mjs`、`src/ui/app.mjs`、`src/persona.mjs`、`src/prefs.mjs`、`src/memory.mjs`）**：为 `lastPredictionByConv`（32）、`gitStateCache`（32）、`sessionCache`（24）补齐最旧键淘汰上限；为 `ensurePersonaFile`、`loadUiPrefs`、`loadStyleMemory` 增加基于 `(path, mtimeMs, size)` 的读盘缓存（返回深拷贝且写盘立即失效），减少 2.5s 轮询磁盘读取。
- **原子写盘异常清理与跨平台路径判定（`src/prefs.mjs`、`src/memory.mjs`、`src/persona.mjs`）**：`saveUiPrefs` 与 `writeMemoryEntriesAtomic` 写盘/重命名异常时自动清理遗留 `.tmp` 临时文件并补齐递增序号；用基于 `path.relative` 且兼容 Windows 大小写的 `isPathInsideDir` 替代前缀字符串判断。
- **超时期望与文档口径对齐（`src/gemini.mjs`）**：将 `medium` 思考档主模型超时从 `12s` 提升至 `15s`，并把 `deep` 深度模式中文硬上限提示词统一为 `60～160 字（硬上限 180 字）` 与 README 保持一致。

## v0.6.0（2026-12-31）

### 新增
- **并发极速双轨预测与交互锁**：自动预测默认同时发出极速轨（`gemini-3.5-flash-lite` + `minimal` 思考）与深度轨（当前强模型，默认 `gemini-4-hydrogen` + `medium` 思考）。实测首屏耗时从约 `24s` 降至约 `2.8s`（快约 8 倍）：未操作面板时深度版就绪后静默升级；一旦悬停卡片、编辑输入框或按快捷键即锁定当前卡片防误触，顶部弹出「切换深度版」横幅按需应用（并保留已输入的自定义草稿）。手动「换一批」、短词扩写与长口语润色保持强模型单轨；`dualTrack` 开关默认开启并持久化至 `ui_prefs.json`。
- **本地多领域自动识别（`src/context-intel.mjs`）**：根据首轮目标、结尾钩子、近期对话与触达文件类型，纯本地自动识别最多 2 个复合领域（代码研发 / 开源文档 / 视频内容 / 科研方案，未命中回退通用协作），向提示词动态注入对应的精炼审视要点并在状态栏悬停提示展示，不增加顶栏控件。
- **只读工作区 Git 态势摘要（`src/context-intel.mjs`）**：从最近一轮工具调用路径定位本地 Git 仓库，以只读方式执行 `git --no-optional-locks status --porcelain=v1 -b`（`400ms` 超时 + `5s` 按仓库缓存），仅提取并发送 1 行抽象摘要（分支名、未提交文件数、`ahead`/`behind` 提交数），不传原始路径、文件名或代码 diff。
- **内联记忆抽屉与 `app_manage_memory` 工具**：点击状态栏「记忆」胶囊展开抽屉，支持开关 **⚡ 极速双轨**、`📌` 钉选黄金样本（免受 60 条滚动淘汰、上限 12 条并获召回加权）以及 `✕` 删除噪音条目。
- **多设备统一同步变量 `PREDICTOR_DATA_DIR`**：支持通过单个目录变量统一存放 `persona_prompt.md`、`ui_prefs.json` 与 `style_memory.jsonl` 以方便跨设备同步（优先级：`PREDICTOR_*_PATH` 单文件覆盖 > `PREDICTOR_DATA_DIR` > CLI 参数 > 默认 `${PLUGIN_DATA}`）。

### 调整与优化
- **本机记忆混合召回升级（`src/memory.mjs`）**：在原有 2-gram 相似度基础上，结合中英高频概念同义词（如「别堆术语」命中「说人话 / AI 味」）、领域重叠、场景匹配与钉选样本加权，并为记忆条目补全稳定 `id`、`pinned` 与 `domains` 字段。
- **双轨缓存隔离与命中率统计**：预测缓存键纳入 `track` 维度，避免极速轨与深度轨串缓存；深度轨结果优先覆盖当前步预测快照，避免极速初稿干扰被动命中率统计。
- **状态栏悬停信息补充**：悬停提示同步展示命中的领域标签与工作区 Git 分支/未提交改动摘要。
- 将 `minimal` 思考档输出预算上调至 `1024` tokens 并收紧各档超时阈值，提升极速轨结构化 JSON 完整率与降级响应速度。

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
