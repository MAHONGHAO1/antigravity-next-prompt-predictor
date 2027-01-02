# 变更记录 / Changelog

本文件按「新增」「调整与优化」「修复」「移除」四栏记录每个版本的实际变动，未发生的栏目不列出。

## v0.7.1（2026-12-31）

### 新增
- **画像自蒸馏 12 条硬上限与人工代谢管理（`src/persona.mjs`、`src/gemini.mjs`、`src/server.mjs`、`src/ui/`）**：新增第 10 个工具 `app_manage_persona_rules`（`APP_ONLY`，支持 `list` / `delete`；服务端现共 10 个工具：`open_panel` + 9 个 `APP_ONLY`），并在记忆抽屉新增 **「已提炼 N/12」** 页签，支持人工逐条删旧腾位。硬不变量：仅删末尾 `## 自动提炼习惯规则（本地记忆蒸馏）` 小节内的条目，绝不触碰手写主画像及小节外任何字节（混合换行符原样保留）；达到 **12 条硬上限** 时拒绝追加并提示先删旧条，绝不静默淘汰；蒸馏模型仅返回可选只读 `overlapHint` 重叠提示，绝不自动改写或删除既有规则。

### 调整与优化
- **闭环雷达精准降噪与首屏复原（`src/transcript.mjs`、`src/context-intel.mjs`、`src/ui/`）**：
  - 仅在尾端波次存在未恢复错误（或最后一次验证失败）时才标 `⚠ 有报错`，中间波次出错但后续已恢复不再误报；
  - 纯文档（`.md`/`.txt`/静态资源等）与对话 `scratch/` 临时脚本豁免 `⚠ 未跑测`，仅改动代码/配置文件才检查跑测状态；
  - 移除宽泛的 `待拍板` / `已改动` 常驻提示，无真事时雷达 `0px` 隐身，把 4 张候选卡完整还给首屏；
  - 右侧文件预览按钮优先挑出代码/配置文件（即便后面连改多份文档也不顶掉主代码文件），并固定右侧 `↗` 箭头，长路径只截断文件名。
- **微调栏真·按需展开与状态栏精简短文案（`src/ui/app.mjs`、`src/ui/index.html`）**：微调条常态保持 `0px` 隐身（静默预填默认草稿时不自动摊开），仅在用户主动聚焦输入框、点击选卡、开始打字或存在微调在途/撤回栈时展开；正常绑定本对话时状态栏省略冗余「已绑定本对话」，显示紧凑短文案（如 `基于 step #271 · 4 Hydrogen`），`380px` 窄屏零截断，同时保留 `预览其他对话` / `自动跟随` / `专业润色` / `草稿扩写` 等非默认提示。
- **旗舰深思模型 `22s` 分模型超时预算与 `4-neon` 同模型备选（`src/gemini.mjs`）**：新增 `resolveAttemptTimeoutMs`，为 `gemini-4-neon` 与 `gemini-4-carbon` 单独放宽超时预算（`low 15s` / `medium 22s` / `high 28s`），常规模型维持 `15s` 快速熔断；同时在 `buildAttemptCascade` 中为 `gemini-4-neon` 补齐同模型 `generateContent` 备选（`interactions → generateContent → 4-hydrogen → ...`）。实测 `gemini-4-neon` 首轮 **`19.30s`** 直出成功（`fallback=false`、`circuitBypassed=false`、二次命中缓存 `3ms`），快轨 `2.23s`，微调 `1.33s`（`70字 → 27字`），消除 15s 线误熔断。
- **画像自蒸馏上下文防截断（`src/persona.mjs`、`src/gemini.mjs`）**：新增 `buildPersonaContextForDistill`，构造蒸馏上下文时优先完整保留末尾蒸馏小节，超长画像仅折叠手写主画像中段，避免长画像（>4000 字）截断既有蒸馏规则导致重复提炼。

### 修复
- **修复真实 `transcript.jsonl` 二次编码参数解包、扩展验证命令识别与内部系统文件预览隔离（`src/transcript.mjs`、`src/context-intel.mjs`）**：新增 `unwrapTranscriptArgValue` 解包 Antigravity 日志中二次 JSON 编码的 `tool_calls[].args`（含 `CommandLine`、`Path` 与 `update_steps.steps`）；扩展验证命令识别支持带中间标志的 `uv run`、`npx tsc`、`npm run test:*` 及引号路径可执行程序；将 `.system_generated/` 与对话级 `scratch/` 内部文件一并排除出雷达右侧文件预览按钮。
- **修复跑测后再改代码误报 `✓ 已验证`（`src/transcript.mjs`）**：在 `extractLatestTurnExecutionSignals` 中，只要先前验证命令后又修改了代码/配置文件即重置 `ranVerifyCommand = false`（恢复提醒 `⚠ 未跑测`），而验证后再改纯文档或 `scratch/` 临时脚本继续保持 `✓ 已验证`。
- **修复记忆脏样本入库与命中率失真（`src/memory.mjs`、`src/gemini.mjs`、`src/server.mjs`）**：
  - 统一剥离开头 `@[Quote] ` 引用前缀（支持嵌套重复），过滤裸斜杠命令（如 `/clear`）与外部粘贴配置样板，阻止噪音写入 `style_memory.jsonl`；
  - 6 键常用语键盘直发或填入原词直接发送（未修改、未钉选）跳过记录 `self_written`，不再拉低命中率；
  - 改进 `classifyOutcomeAgainstCandidates`：短确认句（如 `拖进去了。`、`Proceed!`、`按方案 B 落地`）精准归入 `edited_hit`，同时通过首分句限定与否定极性校验（排除 `要不要` / `是不是` 等正反问句）拦截 `不行！`、`不要改`、`no.`、`stop` 等反义短回复误判命中。
- **修复抽屉删旧/追加并发竞态与混合换行破坏（`src/ui/app.mjs`、`src/persona.mjs`）**：删除已提炼规则在途时切换抽屉页签不再被旧列表请求覆盖；追加规则在途时锁定 `Escape` 关闭与删旧按钮；`appendPersonaRules` 与 `deleteDistilledPersonaRule` 按逐行原样保留混合换行符，小节外正文保持逐字节不变。

## v0.7.0（2026-12-31）

### 新增
- **0ms 顶部闭环雷达条与 `fileView` 侧栏直开（`src/context-intel.mjs`、`src/transcript.mjs`、`src/server.mjs`、`src/ui/`）**：在 `app_poll_state` 阶段按本地确定性规则首屏零延迟渲染单行雷达条（`⚠ 有报错` / `⚠ 未跑测` / `⚡ 待闭环` / `⚡ 待拍板` / `✓ 已验证` / `⚡ 待推送` / 执行中中性态 `✓ 已改动`），预测返回后可选附带 AI 简注精修且不冲淡本地硬告警；本轮改过代码时右侧显示脱敏相对文件名按钮，点击通过 Antigravity `fileView` 在侧栏直开（过滤 `.env`、密钥等敏感文件，原始路径 URI 绝不进 Prompt）。
- **1 秒定向微调条与 5 步撤回（`src/gemini.mjs`、`src/server.mjs`、`src/ui/`）**：新增 `APP_ONLY` 工具 `app_steer_prompt`。输入框为空时隐藏不占空间，输入文字后展开 `更严` / `缩一半` / `补验收` / `拆要点` / `唱反调` 5 个动作键与 `↩ 撤回`（最多 5 步撤回栈）。走 `gemini-3.5-flash-lite` + `minimal` 思考与极简 JSON Schema，实测 **`1.36s～1.84s`**（`70字 → 18～26字`），空白对话也能直接用。
- **自适应模型熔断路由（`src/model-health.mjs`、`src/gemini.mjs`）**：新增内存级按 `model::api` 有界 LRU 健康追踪器（上限 32 条）：首次超时或 `408`/`429`/`5xx` 冷却 **3m**，连续 2 次及以上失败升级为 **10m**，`404` 或 Interactions `400` 协议报错冷却 **15m**（`401`/`403` 不干扰既有冷却）。实测主模型 `gemini-4-neon` 首轮超时降级 **`25.86s`** 后，次轮自动绕过冷却主模型直连 `gemini-4-hydrogen` 仅 **`13.47s`**（直省 **12.4 秒**）；顶栏手动切回原模型会立刻清除该模型冷却并重新探测。
- **记忆抽屉画像自蒸馏（`src/memory.mjs`、`src/persona.mjs`、`src/gemini.mjs`、`src/server.mjs`、`src/ui/`）**：新增 `APP_ONLY` 工具 `app_distill_persona` 与 `app_apply_persona_rules`（服务端总计 9 个工具：`open_panel` + 8 个 `APP_ONLY`）。本机记忆满 8 条解锁「✨ 提炼习惯」（满 10 条且距上次提炼新增满 8 条亮圆点提示），按「钉选 > 改写 > 亲写 > 直采」精选最多 24 条样本对照 `persona_prompt.md` 提炼 2～4 条非重复规则（2-gram Jaccard `>= 0.72` 去重），勾选确认后脱敏并原子追加到 `persona_prompt.md` 末尾专属小节 `## 自动提炼习惯规则（本地记忆蒸馏）`，不覆写原有私有画像。

### 调整与优化
- **快轨实测与降级缓存隔离（`src/gemini.mjs`）**：`gemini-3.5-flash-lite` 快轨初稿实测 **`2.45s～2.53s`**（命中缓存 **`0ms`**），微调 **`1.36s～1.84s`**；熔断绕行或降级产出的预测结果不写入 `predictionCache`，保证主模型恢复或手动清冷却后立即探测主模型，不复用旧降级缓存。
- **验证命令识别与大日志雷达扫描加固（`src/transcript.mjs`、`src/gemini.mjs`）**：扩展测试/构建命令识别（支持 `.cmd`/`.exe`、`node --check`、`dotnet test`、`python -m unittest`，排除 `git commit -m "fix pytest"`、`echo "npm test"` 等误判）；为雷达扫描补上 `512 KB` 尾读重试；微调降级至 `low` 思考模型时放宽输出预算至 `>= 2048` tokens，画像蒸馏遵循各思考档完整输出预算。
- **窄屏布局、浅色对比度与交互竞态保护（`src/ui/index.html`、`src/ui/app.mjs`）**：压紧记忆抽屉蒸馏视图高度上限，保证 `380×680` 窄屏下所有横幅与抽屉同时展开时底部 6 键不被裁切；浅色主题雷达徽章升级至 WCAG AA 对比度（`warn 5.51:1`、`info 4.79:1`、`ok 5.89:1`）；规则追加落盘与抽屉开关解耦，快捷发送和草稿扩写自动取消在途微调，清空输入框同步清空撤回栈。

### 修复
- **修复同模型协议回退误报与执行中误判（`src/gemini.mjs`、`src/context-intel.mjs`）**：同模型由 `interactions` 退回 `generateContent` 不再误报跨模型熔断提示；对话执行中（`turnStatus === "running"`）修改文件显示中性 `已改动`，不提前误报 `未跑测`；修复超过 6 个修改文件或同名不同目录文件时雷达主文件标签错配的问题。
- **修复空规则蒸馏与冷却态边界（`src/model-health.mjs`、`src/server.mjs`、`src/ui/app.mjs`）**：`app_apply_persona_rules` 收到空数组时不推进 `lastDistilledAt`；`app_distill_persona` 返回空规则时同步刷新 `lastDistilledAt` 与前端提示圆点；`cooldownMs === 0` 的非冷却类错误不再覆盖既有冷却记录。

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
