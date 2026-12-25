# 下一句预测侧边栏 (`next-prompt-predictor`)

Antigravity 本地右侧边栏 MCP App 插件：默认打开即锁定绑定当前顶层主对话，结合外置个人沟通画像用 Gemini 3.1 Flash-Lite 预测 3 条真人语气的候选下一句，支持 `Tab` 循环填入、编辑、防串台直发（`app.sendMessage()`）与一键复制。

## 使用方法

1. 在 Antigravity 对话窗口右侧边栏点击 **`+`** 菜单，选择 **「下一句预测」** 打开面板。
2. 默认打开即直接锁定绑定当前顶层主对话（过滤 `/btw` 侧边子对话与子代理轨迹，后台其他对话不抢焦点）；也可在顶部下拉框切换预览其他会话并一键「设为本窗口并启用直发」，或在列表末尾切回可选自动跟随。
3. 面板打开且可见期间轻量检查最新 `step_index`，仅当主对话刚完成一轮最终 `PLANNER_RESPONSE` 或主动点击「刷新 / 换一批」时调用 `gemini-3.1-flash-lite-preview` 生成 3 条候选句；面板关闭或标签页隐藏时零轮询、零配额消耗。
4. 按 `Tab`（或 `Shift+Tab`）在 3 条候选句间循环切换并填入底部可编辑输入框；按 `Ctrl+Enter`（macOS 为 `Cmd+Enter`）或点「发送」直发当前所属主对话，或点「一键复制」。

## 自定义沟通画像

- 首次运行时自动将默认模板复制到 `${PLUGIN_DATA}/persona_prompt.md`（通常位于 `~/.gemini/antigravity/plugin_data/next-prompt-predictor/persona_prompt.md`），升级或重装插件不会覆盖你的自定义修改。
- 直接点击侧边栏右上角 **「沟通画像」** 即可打开编辑，保存后下一次生成立即生效，无需重启。
- 如需指定其他路径，可设置环境变量 `PREDICTOR_PERSONA_PATH`。
