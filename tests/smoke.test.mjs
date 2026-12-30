import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  DEFAULT_QUICK_PHRASES,
  GEMINI_MODEL,
  PROJECT_ROOT,
  buildDialogueContextBlock,
  computeMemoryStats,
  ensurePersonaFile,
  extractAiClosingHook,
  extractLatestTurnExecutionSignals,
  extractRecentDialogueTurns,
  getTranscriptPath,
  inspectTranscriptSummary,
  listTopLevelConversations,
  loadStyleMemory,
  loadUiPrefs,
  predictNextSentences,
  recordStyleMemory,
  redactSecrets,
  resolveEffectiveThinkingLevel,
  resolveOutboundProxyUrl,
  retrieveRelevantMemory,
  saveUiPrefs,
  truncateTailHeavy,
} from "../src/core.mjs";
import { FIXTURE_IDS, createFixtureBrainDir } from "./helpers.mjs";

test("1. 隐私裁剪、中间等待废话替换、首轮目标与风格样本、尾重截断、逆向尾读与脱敏", () => {
  const brainDir = createFixtureBrainDir();
  const fixturePath = getTranscriptPath(FIXTURE_IDS.mainReady, brainDir);

  try {
    const extracted = extractRecentDialogueTurns(fixturePath, {
      maxTurns: 5,
      maxCharsPerMessage: 1200,
    });
    assert.equal(extracted.turns.length, 5, "应严格只保留最近 5 轮");
    assert.ok(extracted.turns[0].userText.includes("第3轮用户提问"));
    assert.ok(extracted.turns[4].assistantText.includes("第7轮AI最终结论回复"));
    assert.ok(
      extracted.turns[4].userText.length <= 1250 &&
        extracted.turns[4].userText.includes("单条过长已截断"),
      "超长单条消息应自动截断"
    );
    assert.ok(
      extracted.initialUserGoal.includes("第1轮用户提问"),
      "应提取首轮用户总目标"
    );

    const block = buildDialogueContextBlock(extracted.turns);
    for (const forbidden of [
      "第1轮",
      "第2轮",
      "SECRET_TIME_META",
      "MODEL_SWITCH_META",
      "INTERNAL_THINKING_MUST_NOT_LEAK",
      "FINAL_THINKING_MUST_NOT_LEAK",
      "SECRET_TOOL_ARG_TOKEN_12345",
      "TERMINAL_STDOUT_FULL_FILE_DUMP_99999",
      "INTERNAL_SYSTEM_WAKEUP_88888",
      "我先调工具查一下内部文件",
    ]) {
      assert.ok(
        !block.includes(forbidden),
        `隐私裁剪后不得包含敏感或冗余片段: ${forbidden}`
      );
    }

    // 中间后台等待废话替换 + 风格样本提取
    const chatterPath = path.join(brainDir, "chatter.jsonl");
    const longEndMarker = "最终结论与待拍板选项_END_MARKER";
    const longReply = `${"背景说明".repeat(320)} ${longEndMarker}`;
    fs.writeFileSync(
      chatterPath,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: "<USER_REQUEST>\n帮我重构预测模块并跑测试\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "正在后台运行构建任务，完成后通知你。",
        }),
        JSON.stringify({
          step_index: 2,
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: "<SYSTEM_MESSAGE>task finished</SYSTEM_MESSAGE>",
        }),
        JSON.stringify({
          step_index: 3,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: longReply,
        }),
        JSON.stringify({
          step_index: 4,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: "<USER_REQUEST>\n说人话\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 5,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "改完了，只动了一个文件。",
        }),
      ].join("\n"),
      "utf8"
    );
    const chatterExt = extractRecentDialogueTurns(chatterPath, { maxTurns: 5 });
    assert.ok(
      !chatterExt.turns[0].assistantText.includes("正在后台运行构建任务"),
      "SYSTEM_MESSAGE 唤醒后的新最终回复应替换中间过渡废话"
    );
    assert.ok(chatterExt.turns[0].assistantText.includes(longEndMarker));
    assert.ok(
      chatterExt.userStyleSamples.includes("说人话"),
      "应提取用户真实短句风格样本"
    );
    const tailHeavy = truncateTailHeavy(longReply, 400);
    assert.ok(tailHeavy.includes(longEndMarker), "尾重截断必须保留末尾结论");
    assert.ok(
      chatterExt.aiClosingHook.includes("改完了，只动了一个文件"),
      "应提取最后一轮 AI 回复结尾钩子"
    );
    assert.ok(
      extractAiClosingHook("第一段背景\n\n第二段方案对比\n\n要不要我直接提交？", 60).includes(
        "要不要我直接提交？"
      ),
      "结尾钩子应优先保留末尾段落问句"
    );

    // 验证分层风格抽样保留 >64 字多行专业指令 + 零泄露执行态提取相对文件名不泄露盘符/密钥
    const richUserPrompt =
      "按以下 2 点重做这一版：\n1. 对标业内高星项目的排版节奏，去掉拗口黑话和 AI 味；\n2. 补充离线单测后给我看改动清单，确认后再提交。";
    const richSteps = [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: `<USER_REQUEST>\n${richUserPrompt}\n</USER_REQUEST>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "正在修改",
        tool_calls: [
          {
            name: "edit_file",
            args: { Path: "/tmp/demo-project/src/gemini.mjs", Replacement: "SECRET_CODE_BODY" },
          },
          {
            name: "read_file",
            args: { Path: "/home/alice_private/notes.md" },
          },
          {
            name: "read_file",
            args: { Path: "/workspace/.env.local" },
          },
          {
            name: "run_command",
            args: { CommandLine: "SECRET_CMD_TOKEN_999" },
          },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "已改完 src/gemini.mjs，要现在发版吗？",
      },
    ];
    const richPath = path.join(brainDir, "rich-signals.jsonl");
    fs.writeFileSync(richPath, richSteps.map((s) => JSON.stringify(s)).join("\n"), "utf8");
    const richExt = extractRecentDialogueTurns(richPath, { maxTurns: 5 });
    assert.ok(
      richExt.userStyleSamples.some((s) => s.includes("对标业内高星项目")),
      "分层风格抽样应保留 >64 字多行专业指令样本"
    );
    assert.deepEqual(
      richExt.executionSignals.touchedFiles,
      ["src/gemini.mjs", "notes.md"],
      "应剥离 /home/<username> 中的用户名且彻底过滤 .env.local 敏感文件名"
    );
    assert.ok(!JSON.stringify(richExt.executionSignals).includes("alice_private"));
    assert.ok(!JSON.stringify(richExt.executionSignals).includes(".env"));
    assert.ok(richExt.executionSignals.toolKinds.includes("修改文件"));
    assert.ok(!JSON.stringify(richExt.executionSignals).includes("SECRET_CODE_BODY"));
    assert.ok(!JSON.stringify(richExt.executionSignals).includes("SECRET_CMD_TOKEN_999"));
    assert.equal(
      extractLatestTurnExecutionSignals(richSteps).touchedFiles[0],
      "src/gemini.mjs"
    );

    // 构造 >360 KB 大文件，验证尾部逆向分块读取不会全量读盘
    const bigPath = path.join(brainDir, "big-transcript.jsonl");
    const bigLines = [];
    const padding = "x".repeat(4000);
    for (let i = 0; i < 80; i++) {
      bigLines.push(
        JSON.stringify({
          step_index: i * 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: `<USER_REQUEST>\n旧轮次 ${i} ${padding}\n</USER_REQUEST>`,
        })
      );
      bigLines.push(
        JSON.stringify({
          step_index: i * 2 + 1,
          source: "MODEL",
          type: "GENERIC",
          status: "DONE",
          content: padding,
        })
      );
    }
    for (let j = 1; j <= 6; j++) {
      bigLines.push(
        JSON.stringify({
          step_index: 200 + j * 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: `<USER_REQUEST>\n末尾提问${j}\n</USER_REQUEST>`,
        })
      );
      if (j < 6) {
        bigLines.push(
          JSON.stringify({
            step_index: 200 + j * 2 + 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: `末尾回复${j}`,
          })
        );
      }
    }
    fs.writeFileSync(bigPath, bigLines.join("\n"), "utf8");
    const bigStat = fs.statSync(bigPath);
    assert.ok(bigStat.size > 350 * 1024, "大文件夹具应超过 350 KB");

    const bigExtracted = extractRecentDialogueTurns(bigPath, { maxTurns: 5 });
    assert.equal(bigExtracted.turns.length, 5);
    assert.ok(
      bigExtracted.bytesRead <= 256 * 1024,
      `应仅读取尾部窗口而非全量文件: bytesRead=${bigExtracted.bytesRead}, size=${bigStat.size}`
    );
    assert.equal(bigExtracted.lastUserStepIndex, 212);
    assert.equal(bigExtracted.lastAssistantStepIndex, 211);
    const halfTurnBlock = buildDialogueContextBlock(bigExtracted.turns);
    assert.ok(
      halfTurnBlock.includes("尚未给出最终回复"),
      "末尾半轮提问应显式标注 AI 尚未给出最终回复以防角色混淆"
    );

    // 密钥与代理凭证脱敏
    const fakeSecret = "mySuperSecretTestKey987654";
    const scrubbed = redactSecrets(
      `err url?key=${fakeSecret} proxy=http://alice:pass123@127.0.0.1:7897 Proxy-Authorization: Basic YWxpY2U6cGFzczEyMw== x-goog-api-key: ${fakeSecret} AIzaSyDummy12345678901234567890`,
      [fakeSecret]
    );
    assert.ok(!scrubbed.includes(fakeSecret));
    assert.ok(!scrubbed.includes("pass123"));
    assert.ok(!scrubbed.includes("YWxpY2U6"));
    assert.ok(!scrubbed.includes("AIzaSyDummy"));

    // NO_PROXY 检查
    const prevProxy = process.env.HTTPS_PROXY;
    const prevNoProxy = process.env.NO_PROXY;
    try {
      process.env.HTTPS_PROXY = "http://127.0.0.1:7897";
      process.env.NO_PROXY = "localhost,.googleapis.com";
      assert.equal(
        resolveOutboundProxyUrl("generativelanguage.googleapis.com"),
        null,
        "命中 NO_PROXY 后应返回 null 直连"
      );
      process.env.NO_PROXY = "localhost";
      assert.equal(
        resolveOutboundProxyUrl("generativelanguage.googleapis.com"),
        "http://127.0.0.1:7897"
      );
    } finally {
      if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevProxy;
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
    }
  } finally {
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test("2. 夹具会话枚举：100% 过滤 /btw 与子代理，且按真实人机对话时间排序不被后台工具抢焦点", async () => {
  const brainDir = createFixtureBrainDir();
  try {
    const btwSum = inspectTranscriptSummary(
      getTranscriptPath(FIXTURE_IDS.btwSide, brainDir)
    );
    assert.equal(btwSum?.isTopLevelUserConversation, false);

    const subSum = inspectTranscriptSummary(
      getTranscriptPath(FIXTURE_IDS.subagent, brainDir)
    );
    assert.equal(subSum?.isTopLevelUserConversation, false);

    const listing = await listTopLevelConversations({
      brainDir,
      lsAddress: "",
      csrfToken: "",
      limit: 10,
    });
    assert.equal(listing.discoverySource, "brain_transcript");
    assert.deepEqual(
      listing.conversations.map((c) => c.id),
      [FIXTURE_IDS.mainReady, FIXTURE_IDS.mainAltRunning],
      "应排除 /btw 与子代理，并让真实对话时间更新的 mainReady 排在第一位"
    );
  } finally {
    fs.rmSync(brainDir, { recursive: true, force: true });
  }
});

test("3. 画像引导与 v0.2.0 自动升级、ui_prefs 持久化、场景自适应 4 条预测、草稿扩写与模型 404 回退", async () => {
  const brainDir = createFixtureBrainDir();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-data-"));
  const userPersonaPath = path.join(dataDir, "persona_prompt.md");
  const legacyPersonaPath = path.join(dataDir, "legacy_persona.md");
  const prefsPath = path.join(dataDir, "ui_prefs.json");
  const templatePath = path.join(PROJECT_ROOT, "config", "persona_prompt.md");

  try {
    assert.equal(fs.existsSync(userPersonaPath), false);
    const bootstrapped = ensurePersonaFile(userPersonaPath, templatePath);
    assert.equal(bootstrapped, userPersonaPath);
    assert.equal(fs.existsSync(userPersonaPath), true);

    // 用户自定义修改后绝不覆盖
    fs.writeFileSync(userPersonaPath, "# MY CUSTOM PERSONA\n保持简短。", "utf8");
    ensurePersonaFile(userPersonaPath, templatePath);
    assert.ok(fs.readFileSync(userPersonaPath, "utf8").includes("MY CUSTOM PERSONA"));

    // 未改动的 v0.2.0、v0.3.0 与 v0.4.1/v0.4.4 旧默认模板均自动升级到 v0.5.0
    const pad = "测".repeat(1200);
    fs.writeFileSync(
      legacyPersonaPath,
      [
        "# 个人沟通画像（Antigravity 下一句预测）",
        pad,
        "## 每次必须输出的 3 条候选句结构",
        "1. `confirm_advance`（确认 / 推进下一步）：",
        "## 口吻参考（只学节奏与劲道，别照抄无关业务词）",
      ].join("\n"),
      "utf8"
    );
    ensurePersonaFile(legacyPersonaPath, templatePath);
    assert.ok(
      fs.readFileSync(legacyPersonaPath, "utf8").includes("v0.5.0"),
      "未改动的 v0.2.0 默认模板应自动升级到 v0.5.0"
    );

    const legacyV030Path = path.join(dataDir, "legacy_v030_persona.md");
    fs.writeFileSync(
      legacyV030Path,
      [
        "# 个人沟通画像（Antigravity 下一句预测 · v0.3.0）",
        "测".repeat(650),
        "中文通常 **4～26 个字**（英文 2～14 词），能 6 个字说完，绝不凑成 30 个字。",
      ].join("\n"),
      "utf8"
    );
    ensurePersonaFile(legacyV030Path, templatePath);
    assert.ok(
      fs.readFileSync(legacyV030Path, "utf8").includes("v0.5.0"),
      "未改动的 v0.3.0 默认模板应自动升级到 v0.5.0"
    );

    const legacyV041Path = path.join(dataDir, "legacy_v041_persona.md");
    fs.writeFileSync(
      legacyV041Path,
      [
        "# 提示词专家画像（Antigravity 下一句预测 · v0.4.1）",
        "测".repeat(950),
        "- 重复底部 6 键常用语（“继续”“Review 改动”“跑测试贴结果”“说人话讲重点”“只改这处别加戏”“核对并 commit”）。",
        "- 只修 `src/gemini.mjs` 的代理超时监听，不改外部导出；修完跑通离线单测并贴通过日志。",
      ].join("\n"),
      "utf8"
    );
    ensurePersonaFile(legacyV041Path, templatePath);
    assert.ok(
      fs.readFileSync(legacyV041Path, "utf8").includes("v0.5.0"),
      "未改动的 v0.4.1 默认模板应自动升级到 v0.5.0"
    );

    // prefs 持久化读写（含 thinkingLevel、lengthMode、新 6 键默认与旧版 v0.3.x 平滑升级）
    const defPrefs = loadUiPrefs(prefsPath);
    assert.equal(defPrefs.quickPhrases.length, 6);
    assert.equal(defPrefs.quickPhrases[0].label, "确认开工");
    assert.equal(defPrefs.quickPhrases[5].label, "先拷问方案");
    assert.equal(defPrefs.model, "gemini-4-hydrogen");
    assert.equal(defPrefs.thinkingLevel, "medium");
    assert.equal(defPrefs.lengthMode, "adaptive");

    const legacyPrefsPath = path.join(dataDir, "legacy_prefs.json");
    const exactLegacyQuickPhrases = [
      { label: "继续", text: "继续" },
      {
        label: "Review 改动",
        text: "把刚才的改动自己 review 一遍，看看有没有边界问题或漏掉的地方。",
      },
      {
        label: "跑测试贴结果",
        text: "本机实测跑一遍测试，把真实输出贴出来看一下。",
      },
      {
        label: "说人话讲重点",
        text: "说人话，直接讲核心结论和要怎么改，别堆术语。",
      },
      {
        label: "只改这处别加戏",
        text: "只改这一处，别动无关文件，也别加没要求的配置和抽象。",
      },
      {
        label: "核对并 commit",
        text: "按规矩核对一遍变更清单和测试结果，没问题就 commit 掉。",
      },
    ];
    fs.writeFileSync(
      legacyPrefsPath,
      JSON.stringify({
        model: "gemini-3.1-flash-lite-preview",
        quickPhrases: exactLegacyQuickPhrases,
      }),
      "utf8"
    );
    const migratedPrefs = loadUiPrefs(legacyPrefsPath);
    assert.equal(
      migratedPrefs.model,
      "gemini-4-hydrogen",
      "无 thinkingLevel 字段的旧版 v0.3.x 默认模型应平滑升至 gemini-4-hydrogen"
    );
    assert.equal(
      migratedPrefs.quickPhrases[0].label,
      "确认开工",
      "未改动的旧版 v0.3.x 六键常用语应平滑升级为新版 6 键"
    );
    assert.equal(migratedPrefs.quickPhrases[5].label, "先拷问方案");

    // 负向用例：保留全部 6 个旧 label 但修改了任意一条 text 时，绝不能被自动覆盖
    const legacyCustomTextPath = path.join(dataDir, "legacy_custom_text_prefs.json");
    const customReviewText = "我自定义的 review 指令，重点查 SQL 注入。";
    const customizedLegacyPhrases = exactLegacyQuickPhrases.map((item, idx) =>
      idx === 1 ? { ...item, text: customReviewText } : { ...item }
    );
    fs.writeFileSync(
      legacyCustomTextPath,
      JSON.stringify({
        model: "gemini-4-hydrogen",
        thinkingLevel: "medium",
        quickPhrases: customizedLegacyPhrases,
      }),
      "utf8"
    );
    const keptCustomPrefs = loadUiPrefs(legacyCustomTextPath);
    assert.equal(
      keptCustomPrefs.quickPhrases[0].label,
      "继续",
      "保留旧 label 但修改过 text 的常用语不得触发迁移覆盖"
    );
    assert.equal(keptCustomPrefs.quickPhrases[1].text, customReviewText);

    // 即使显式带有 thinkingLevel，旧的非官方 gemini-helium 与 preview 兜底也应平滑迁移
    const legacyHeliumPrefsPath = path.join(dataDir, "legacy_helium_prefs.json");
    fs.writeFileSync(
      legacyHeliumPrefsPath,
      JSON.stringify({
        model: "gemini-helium",
        thinkingLevel: "medium",
        quickPhrases: DEFAULT_QUICK_PHRASES,
      }),
      "utf8"
    );
    assert.equal(
      loadUiPrefs(legacyHeliumPrefsPath).model,
      "gemini-4-hydrogen",
      "非官方模型名 gemini-helium 应自动迁移到 gemini-4-hydrogen"
    );

    const legacyLitePreviewPath = path.join(dataDir, "legacy_lite_preview.json");
    fs.writeFileSync(
      legacyLitePreviewPath,
      JSON.stringify({
        model: "gemini-3.1-flash-lite-preview",
        thinkingLevel: "minimal",
        quickPhrases: DEFAULT_QUICK_PHRASES,
      }),
      "utf8"
    );
    assert.equal(
      loadUiPrefs(legacyLitePreviewPath).model,
      "gemini-3.1-flash-lite",
      "带显式 thinkingLevel 的旧版 3.1 flash-lite preview 应平滑映射到稳定版"
    );

    // 思考深度按模型合法范围夹紧
    assert.equal(resolveEffectiveThinkingLevel("gemini-4-hydrogen", "minimal"), "low");
    assert.equal(resolveEffectiveThinkingLevel("gemini-4-carbon", "minimal"), "low");
    assert.equal(resolveEffectiveThinkingLevel("gemini-3.8-flash", "minimal"), "low");
    assert.equal(resolveEffectiveThinkingLevel("gemini-3.5-flash-lite", "minimal"), "minimal");

    const savedPrefs = saveUiPrefs(prefsPath, {
      model: "gemini-4-neon",
      thinkingLevel: "high",
      lengthMode: "deep",
      quickPhrases: [{ label: "跑单测", text: "跑一下单元测试并贴输出。" }],
    });
    assert.equal(savedPrefs.model, "gemini-4-neon");
    assert.equal(savedPrefs.thinkingLevel, "high");
    assert.equal(savedPrefs.lengthMode, "deep");
    assert.equal(savedPrefs.quickPhrases[0].label, "跑单测");
    assert.equal(loadUiPrefs(prefsPath).model, "gemini-4-neon");
    assert.equal(loadUiPrefs(prefsPath).thinkingLevel, "high");
    assert.equal(loadUiPrefs(prefsPath).lengthMode, "deep");

    // 强模型优先级联：4-neon (interactions 429) -> 4-hydrogen (generateContent 200, 过滤 thought part)
    let callCount = 0;
    const seenEndpoints = [];
    const seenPrompts = [];
    const seenMeta = [];
    const mockTransport = async (endpoint, body, usedModel, meta = {}) => {
      callCount += 1;
      seenEndpoints.push(endpoint);
      seenPrompts.push(
        typeof body?.input === "string"
          ? body.input
          : body?.contents?.[0]?.parts?.[0]?.text || ""
      );
      seenMeta.push({
        model: usedModel,
        api: meta.api,
        headers: meta.headers,
        store: body?.store,
        responseFormat: body?.response_format,
        maxTokens:
          body?.generation_config?.max_output_tokens ||
          body?.generationConfig?.maxOutputTokens ||
          0,
        thinkingLevel:
          body?.generation_config?.thinking_level ||
          body?.generationConfig?.thinkingConfig?.thinkingLevel ||
          "",
      });
      if (usedModel === "gemini-4-neon") {
        return {
          statusCode: 429,
          body: '{"error":{"code":429,"message":"quota exceeded","status":"RESOURCE_EXHAUSTED"}}',
        };
      }
      if (meta.api === "interactions") {
        return {
          statusCode: 200,
          body: JSON.stringify({
            steps: [
              { type: "thought", summary: "internal reasoning" },
              {
                type: "model_output",
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      scene: "draft_expand",
                      candidates: [
                        { tag: "直白扩写", text: "关于断网兜底，按最小方案补个超时重试。" },
                        { tag: "追问证据", text: "断网时现在真实报错是什么？贴出来看看。" },
                        { tag: "收束范围", text: "只修断网超时，别动其他模块。" },
                        { tag: "补测试", text: "给断网超时补一条离线单测。" },
                      ],
                    }),
                  },
                ],
              },
            ],
          }),
        };
      }
      return {
        statusCode: 200,
        body: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: "INTERNAL THOUGHT MUST BE IGNORED" },
                  {
                    text: JSON.stringify({
                      scene: "verify_or_probe",
                      candidates: [
                        { tag: "直接拍板", text: "1. **按这个最小方案改，跑完贴输出。**" },
                        { tag: "追问边界", text: "断网或没权限时会不会卡死？" },
                        { tag: "收束范围", text: "只改这一处，无关文件别动。" },
                        { tag: "核对清单", text: "顺便把修改清单贴一下。" },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    };

    const first = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: "gemini-4-neon",
      thinkingLevel: "high",
      quickPhrases: DEFAULT_QUICK_PHRASES,
      customTransport: mockTransport,
    });
    assert.equal(seenMeta[0].api, "interactions");
    assert.equal(seenMeta[0].store, false);
    assert.equal(seenMeta[0].headers?.["Api-Revision"], "2026-05-20");
    assert.equal(seenMeta[0].responseFormat?.type, "text");
    assert.equal(seenMeta[0].responseFormat?.mime_type, "application/json");
    assert.equal(seenMeta[0].responseFormat?.schema?.type, "object");
    assert.equal(seenMeta[0].thinkingLevel, "high");
    assert.equal(seenMeta[0].maxTokens, 8192);
    assert.equal(first.model, "gemini-4-hydrogen", "4-neon 429 应优先回退到 4-hydrogen 而不是 Flash-Lite");
    assert.equal(first.modelLabel, "4 Hydrogen");
    assert.equal(first.apiUsed, "generateContent");
    assert.equal(first.fallbackUsed, true);
    assert.equal(first.fallbackReason, "HTTP 429");
    assert.equal(seenMeta[1].thinkingLevel, "HIGH");
    assert.equal(first.candidates.length, 4);
    assert.equal(first.candidates[0].label, "★ 直接拍板");
    assert.equal(first.candidates[0].text, "按这个最小方案改，跑完贴输出。");
    assert.equal(first.fromCache, false);
    assert.ok(seenPrompts[1].includes("<initial_goal>"));
    assert.ok(seenPrompts[1].includes("<quick_keypad_phrases>"));
    assert.ok(seenPrompts[1].includes("<thinking_focus>"));
    assert.equal(callCount, 2);

    // 全部备用模型都返回 503 时，应返回友好中文提示而非原始 JSON
    await assert.rejects(
      () =>
        predictNextSentences({
          conversationId: FIXTURE_IDS.mainReady,
          brainDir,
          personaPath: userPersonaPath,
          defaultPersonaPath: templatePath,
          model: "gemini-4-hydrogen",
          thinkingLevel: "medium",
          forceRefresh: true,
          customTransport: async () => ({
            statusCode: 503,
            body: '{"error":{"code":503,"message":"high demand","status":"UNAVAILABLE"}}',
          }),
        }),
      (err) =>
        err.message.includes("高峰繁忙 (503)") && !err.message.includes('"error"')
    );

    // 同一请求模型与思考深度未强制刷新命中缓存
    const second = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: "gemini-4-neon",
      thinkingLevel: "high",
      quickPhrases: DEFAULT_QUICK_PHRASES,
      customTransport: mockTransport,
    });
    assert.equal(second.fromCache, true);
    assert.equal(callCount, 2);

    // 修改 quickPhrases 后不得误命中旧缓存
    const afterPhraseChange = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: "gemini-4-neon",
      thinkingLevel: "high",
      quickPhrases: [{ label: "只查日志", text: "先只读查日志定位根因，先别改代码。" }],
      customTransport: mockTransport,
    });
    assert.equal(afterPhraseChange.fromCache, false);
    assert.equal(callCount, 4);

    // gemini-4-carbon 遇到 Interactions HTTP 400 时，跳过同协议 4-neon 直接降级到 4-hydrogen (generateContent)
    const carbonAttempts = [];
    const carbonRes = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: "gemini-4-carbon",
      thinkingLevel: "minimal",
      forceRefresh: true,
      customTransport: async (_endpoint, body, usedModel, meta = {}) => {
        carbonAttempts.push({
          model: usedModel,
          api: meta.api,
          thinking:
            body?.generation_config?.thinking_level ||
            body?.generationConfig?.thinkingConfig?.thinkingLevel,
        });
        if (meta.api === "interactions") {
          return { statusCode: 400, body: '{"error":{"message":"bad schema"}}' };
        }
        return {
          statusCode: 200,
          body: JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        scene: "verify_or_probe",
                        candidates: [
                          { tag: "先查根因", text: "先只读核对 400 返回体再动代码，贴出关键字段。" },
                          { tag: "最小修复", text: "只改 response_format 结构，不动其他导出并跑全量单测。" },
                          { tag: "边界测试", text: "补一条 4-carbon 遇 400 跳级降级的离线用例。" },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        };
      },
    });
    assert.deepEqual(
      carbonAttempts.map((a) => `${a.model}:${a.api}`),
      ["gemini-4-carbon:interactions", "gemini-4-hydrogen:generateContent"],
      "4-carbon 撞 Interactions 400 应直接跳过 4-neon(interactions) 降级至 4-hydrogen(generateContent)"
    );
    assert.equal(carbonAttempts[0].thinking, "low", "4-carbon 收到 minimal 应自动升档为 low");
    assert.equal(carbonRes.model, "gemini-4-hydrogen");
    assert.equal(carbonRes.effectiveThinkingLevel, "low");
    assert.equal(carbonRes.fallbackUsed, true);

    // Interactions API steps 解析 + draftHint 草稿扩写不走缓存
    const expanded = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: GEMINI_MODEL,
      thinkingLevel: "medium",
      draftHint: "断网兜底",
      customTransport: mockTransport,
    });
    assert.equal(expanded.apiUsed, "interactions");
    assert.equal(expanded.isDraftExpand, true);
    assert.equal(expanded.scene, "draft_expand");
    assert.equal(expanded.fromCache, false);
    assert.ok(
      seenPrompts[seenPrompts.length - 1].includes('<draft_hint mode="expand">\n断网兜底\n</draft_hint>')
    );
    assert.equal(seenMeta[seenMeta.length - 1].maxTokens, 4096);
    assert.equal(callCount, 5);

    // 空对话 / 无 transcript 文件时，草稿扩写仍可独立运行
    const standaloneExpand = await predictNextSentences({
      conversationId: "",
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: GEMINI_MODEL,
      thinkingLevel: "medium",
      draftHint: "重试退避策略",
      customTransport: mockTransport,
    });
    assert.equal(standaloneExpand.isDraftExpand, true);
    assert.equal(standaloneExpand.conversationId, null);
    assert.equal(standaloneExpand.basedOnStepIndex, null);
    assert.equal(standaloneExpand.turnCountUsed, 0);
    assert.equal(standaloneExpand.candidates.length, 4);
    assert.equal(callCount, 6);

    // 私有自学习记忆写入、检索召回、命中率统计与注入 <personal_history_memory>
    const memoryPath = path.join(dataDir, "style_memory.jsonl");
    recordStyleMemory(memoryPath, {
      conversationId: FIXTURE_IDS.mainReady,
      stepIndex: 10,
      outcome: "exact_hit",
      aiHook: "方案已就绪，要不要直接开工改代码？",
      userReply: "OK，按推荐方案一步做到位并跑通单测。",
      scene: "answer_choice",
    });
    recordStyleMemory(memoryPath, {
      conversationId: FIXTURE_IDS.mainReady,
      stepIndex: 12,
      outcome: "self_written",
      aiHook: "文档文案已更新完成，请审阅。",
      userReply: "AI味太浓了，对标高星开源项目重新写一版人话文案。",
      scene: "verify_or_probe",
    });
    recordStyleMemory(memoryPath, {
      conversationId: FIXTURE_IDS.mainReady,
      stepIndex: 14,
      outcome: "edited_hit",
      aiHook: "测试全部通过，是否提交本地分支？",
      userReply: "先贴一下 diff 清单，确认无误再 commit。",
      scene: "wrap_up",
    });
    assert.equal(loadStyleMemory(memoryPath).length, 3);
    const memStats = computeMemoryStats(memoryPath);
    assert.equal(memStats.recentCount, 3);
    assert.equal(memStats.exactHits, 1);
    assert.equal(memStats.editedHits, 1);
    assert.equal(memStats.hitRatePct, 67);
    // 显式侧边栏发送（无 stepIndex）后，即使长任务超过 90 秒才被动观测到同一句，也应合并而非重复记账
    const mergeMemPath = path.join(dataDir, "merge_memory.jsonl");
    recordStyleMemory(mergeMemPath, {
      conversationId: FIXTURE_IDS.mainReady,
      stepIndex: null,
      outcome: "exact_hit",
      aiHook: "方案就绪，是否开始？",
      userReply: "直接开工并跑通测试。",
    });
    // 手动把记录时间戳回拨 5 分钟，模拟 AI 跑了 5 分钟长任务后再触发被动观测
    const aged = loadStyleMemory(mergeMemPath).map((e) => ({
      ...e,
      ts: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    }));
    fs.writeFileSync(mergeMemPath, `${JSON.stringify(aged[0])}\n`, "utf8");
    recordStyleMemory(mergeMemPath, {
      conversationId: FIXTURE_IDS.mainReady,
      stepIndex: 88,
      outcome: "self_written",
      aiHook: "方案就绪，是否开始？",
      userReply: "直接开工并跑通测试。",
    });
    const mergedEntries = loadStyleMemory(mergeMemPath);
    assert.equal(mergedEntries.length, 1, "显式发送与长任务后被动观测应合并为 1 条，不得重复计入");
    assert.equal(mergedEntries[0].stepIndex, 88);
    assert.equal(mergedEntries[0].outcome, "exact_hit", "合并后应保留更精确的 exact_hit 结论");

    const recalled = retrieveRelevantMemory(memoryPath, {
      aiHook: "文档文案已改完，你看怎么样？",
      limit: 2,
    });
    assert.ok(recalled[0].userReply.includes("AI味太浓"));

    // 长口语（>25 字）自动进入 draft_polish 专业润色，且 adaptive/deep 保留多行分点
    let polishPromptSeen = "";
    const polishRes = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      memoryPath,
      model: GEMINI_MODEL,
      lengthMode: "deep",
      draftHint:
        "我觉得这版文案读起来还是太拗口太像机器写的了，你能不能去参考下业内最火的开源项目怎么写简介，把结构梳理清爽一点再给我看",
      customTransport: async (_endpoint, body) => {
        polishPromptSeen = body?.input || "";
        return {
          statusCode: 200,
          body: JSON.stringify({
            steps: [
              {
                type: "model_output",
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      scene: "draft_polish",
                      candidates: [
                        { tag: "精炼直发", text: "这版文案太拗口、AI 味重，参考同类高星开源项目的写法重整结构后再给我看。" },
                        {
                          tag: "结构分点",
                          text: "按以下 2 点重写这版简介：\n1. 对标同类头部开源项目，去掉机器腔与堆砌术语；\n2. 精简结构先突出核心卖点与上手路径，改完先贴对比。",
                        },
                        { tag: "本质追问", text: "这版简介为什么写得这么绕？先提炼 3 个核心卖点，用人话重写首屏。" },
                      ],
                    }),
                  },
                ],
              },
            ],
          }),
        };
      },
    });
    assert.equal(polishRes.draftMode, "polish");
    assert.equal(polishRes.scene, "draft_polish");
    assert.equal(polishRes.lengthMode, "deep");
    assert.ok(polishRes.memoryUsedCount > 0);
    assert.ok(polishPromptSeen.includes("<personal_history_memory"));
    assert.ok(polishPromptSeen.includes("<ai_closing_hook>"));
    assert.ok(polishPromptSeen.includes("长口语一键专业化润色模式"));
    assert.ok(
      polishRes.candidates[1].text.includes("\n1. "),
      "deep/adaptive 模式下必须保留结构化多行分点"
    );

    // 被动自学习闭环：用户在主对话直接打字推进新轮次，下一次预测应自动沉淀 self_written/edited_hit/exact_hit 记忆
    const passiveConvId = "55555555-5555-4555-8555-555555555555";
    const passivePath = getTranscriptPath(passiveConvId, brainDir);
    fs.mkdirSync(path.dirname(passivePath), { recursive: true });
    const passiveLines = [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\n帮我检查 README 结构\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "检查完了，要不要我直接按标准重写首屏？",
      }),
    ];
    fs.writeFileSync(passivePath, passiveLines.join("\n"), "utf8");
    const passiveMemPath = path.join(dataDir, "passive_memory.jsonl");
    await predictNextSentences({
      conversationId: passiveConvId,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      memoryPath: passiveMemPath,
      model: GEMINI_MODEL,
      customTransport: mockTransport,
    });
    // 追加用户自己在主窗口发出的真实下一句 + AI 回复
    passiveLines.push(
      JSON.stringify({
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\n先别动原文件，给我3个首屏改写版本对比再拍板。\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "好的，这是 3 个候选版本。",
      })
    );
    fs.writeFileSync(passivePath, passiveLines.join("\n"), "utf8");
    await predictNextSentences({
      conversationId: passiveConvId,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      memoryPath: passiveMemPath,
      model: GEMINI_MODEL,
      customTransport: mockTransport,
    });
    const passiveEntries = loadStyleMemory(passiveMemPath);
    assert.equal(passiveEntries.length, 1, "主对话推进新轮次时应自动被动记录 1 条用户真实发言记忆");
    assert.ok(passiveEntries[0].userReply.includes("先别动原文件"));
    assert.equal(passiveEntries[0].outcome, "self_written");

    // 验证 28 词（~175 字符）英文专家级指令不会被旧 120 字符阈值截断
    const longEnPrompt =
      "Fix only the proxy timeout listener in src/gemini.mjs without changing external exports or adding dependencies; run the offline unit tests and paste the exact pass log before committing.";
    const enRes = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: GEMINI_MODEL,
      forceRefresh: true,
      customTransport: async () => ({
        statusCode: 200,
        body: JSON.stringify({
          steps: [
            {
              type: "model_output",
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    scene: "verify_or_probe",
                    candidates: [
                      { tag: "Exact fix", text: longEnPrompt },
                      { tag: "Read-only", text: "Inspect the live 503 logs read-only first and report the root cause in 3 lines." },
                      { tag: "Edge tests", text: "Add offline tests for timeout and invalid API key without touching unrelated modules." },
                    ],
                  }),
                },
              ],
            },
          ],
        }),
      }),
    });
    assert.equal(enRes.candidates[0].text, longEnPrompt, "长英文专家指令不得在 120 字符处被腰斩");
  } finally {
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("4. 打包后 dist/server.cjs MCP stdio 握手、工具名 <=64 字符、APP_ONLY 无 resourceUri 与 app_save_prefs", async () => {
  const brainDir = createFixtureBrainDir();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-mcp-data-"));
  const distServer = path.join(PROJECT_ROOT, "dist", "server.cjs");
  const distHtml = path.join(PROJECT_ROOT, "dist", "app.html");
  const defaultPersona = path.join(PROJECT_ROOT, "config", "persona_prompt.md");

  assert.ok(fs.existsSync(distServer), "dist/server.cjs 应已构建");
  assert.ok(fs.existsSync(distHtml), "dist/app.html 应已构建");

  const client = new Client(
    { name: "npp-offline-smoke", version: "0.3.0" },
    { capabilities: {} }
  );
  const transport = new StdioClientTransport({
    command: "node",
    args: [
      distServer,
      `--app-html=${distHtml}`,
      `--persona=${path.join(dataDir, "persona_prompt.md")}`,
      `--default-persona=${defaultPersona}`,
      `--prefs=${path.join(dataDir, "ui_prefs.json")}`,
      `--brain-dir=${brainDir}`,
    ],
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: "",
      ANTIGRAVITY_CSRF_TOKEN: "",
      PREDICTOR_PERSONA_PATH: "",
      PREDICTOR_PREFS_PATH: "",
    },
  });

  await client.connect(transport);
  try {
    const toolsRes = await client.listTools();
    for (const t of toolsRes.tools) {
      const fullName = `mcp_next-prompt-predictor_app_${t.name}`;
      assert.ok(fullName.length <= 64, `工具全名超出 64 字符上限: ${fullName}`);
    }

    const openTool = toolsRes.tools.find((t) => t.name === "open_panel");
    assert.ok(openTool);
    assert.equal(openTool._meta?.ui?.resourceUri, "ui://next-prompt-predictor/app.html");
    const entrypoints = openTool._meta?.["com.google.antigravity/ui"]?.entrypoints || [];
    assert.equal(entrypoints[0]?.type, "aux_pane");

    for (const appToolName of [
      "app_poll_state",
      "app_predict_next",
      "app_save_prefs",
      "app_record_feedback",
    ]) {
      const t = toolsRes.tools.find((x) => x.name === appToolName);
      assert.ok(t, `应注册工具 ${appToolName}`);
      assert.deepEqual(t._meta?.ui?.visibility, ["app"]);
      assert.equal(t._meta?.ui?.resourceUri, undefined);
    }

    const resRead = await client.readResource({
      uri: "ui://next-prompt-predictor/app.html",
    });
    const htmlContent = resRead.contents?.[0]?.text || "";
    assert.equal(resRead.contents?.[0]?.mimeType, "text/html;profile=mcp-app");
    assert.ok(htmlContent.includes("<script>"));
    assert.ok(!/<script[^>]+src=/i.test(htmlContent));
    assert.ok(!/<link[^>]+rel=["']stylesheet["']/i.test(htmlContent));
    assert.ok(!htmlContent.includes("localStorage"), "前端单文件严禁使用 localStorage");

    const openRes = await client.callTool({ name: "open_panel", arguments: {} });
    assert.equal(Boolean(openRes.isError), false);
    assert.equal(openRes.structuredContent?.activeConversationId, FIXTURE_IDS.mainReady);
    assert.equal(openRes.structuredContent?.prefs?.quickPhrases?.length, 6);
    assert.equal(
      fs.existsSync(path.join(dataDir, "persona_prompt.md")),
      true,
      "首次调用 open_panel 后应自动引导生成持久化画像文件"
    );

    const saveRes = await client.callTool({
      name: "app_save_prefs",
      arguments: {
        model: "gemini-3.5-flash-lite",
        lengthMode: "deep",
        quickPhrases: [
          { label: "继续", text: "继续" },
          { label: "跑全量", text: "跑一下全量测试。" },
        ],
      },
    });
    assert.equal(Boolean(saveRes.isError), false);
    assert.equal(saveRes.structuredContent?.prefs?.model, "gemini-3.5-flash-lite");
    assert.equal(saveRes.structuredContent?.prefs?.lengthMode, "deep");

    const fbRes = await client.callTool({
      name: "app_record_feedback",
      arguments: {
        conversationId: FIXTURE_IDS.mainReady,
        outcome: "exact_hit",
        aiHook: "方案就绪，是否开干？",
        userReply: "确认，直接按推荐方案落地并跑测试。",
      },
    });
    assert.equal(Boolean(fbRes.isError), false);
    assert.equal(fbRes.structuredContent?.memoryStats?.exactHits, 1);

    const pollRes = await client.callTool({ name: "app_poll_state", arguments: {} });
    assert.equal(pollRes.structuredContent?.prefs?.model, "gemini-3.5-flash-lite");
    assert.equal(pollRes.structuredContent?.prefs?.lengthMode, "deep");
    assert.equal(pollRes.structuredContent?.prefs?.quickPhrases?.[1]?.label, "跑全量");
    assert.equal(pollRes.structuredContent?.memoryStats?.total, 1);
  } finally {
    await client.close();
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("5. 开源净室扫描：零本机用户名、绝对用户路径、内部项目编号或个人 UUID 残留", () => {
  const readmeTarget = fs.existsSync(
    path.join(PROJECT_ROOT, "OPEN_SOURCE_README.md")
  )
    ? "OPEN_SOURCE_README.md"
    : "README.md";
  const targets = [
    "src",
    "plugin",
    "config",
    "examples",
    "scripts",
    "tests",
    ".github",
    "LICENSE",
    "CHANGELOG.md",
    readmeTarget,
    "package.json",
  ];

  // 运行时拼接禁词，避免本测试文件自身命中
  const forbiddenPatterns = [
    { label: "Windows user dir slash", re: new RegExp("C:/" + "Users/", "i") },
    { label: "Windows user dir backslash", re: new RegExp("C:\\\\" + "Users\\\\", "i") },
    { label: "Internal username", re: new RegExp("\\b" + "E" + "DY" + "\\b") },
    { label: "Internal project id", re: new RegExp("Project_" + "064") },
    { label: "Internal handoff term", re: new RegExp("交" + "接") },
    { label: "Old personal btw uuid", re: new RegExp("9a179a0f" + "-4bee-42cf") },
    { label: "Old personal subagent uuid", re: new RegExp("10c44aa0" + "-556b-4f7b") },
  ];

  function collectFiles(relTarget) {
    const abs = path.join(PROJECT_ROOT, relTarget);
    if (!fs.existsSync(abs)) return [];
    const st = fs.statSync(abs);
    if (st.isFile()) return [abs];
    const files = [];
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const child = path.join(abs, ent.name);
      if (ent.isDirectory()) {
        files.push(...collectFiles(path.relative(PROJECT_ROOT, child)));
      } else if (
        /\.(mjs|js|cjs|json|md|html|svg|ya?ml)$/i.test(ent.name) ||
        ent.name === "LICENSE"
      ) {
        files.push(child);
      }
    }
    return files;
  }

  const hits = [];
  for (const t of targets) {
    for (const file of collectFiles(t)) {
      const text = fs.readFileSync(file, "utf8");
      const rel = path.relative(PROJECT_ROOT, file);
      for (const pat of forbiddenPatterns) {
        if (pat.re.test(text)) {
          hits.push(`${rel}: matched ${pat.label}`);
        }
      }
    }
  }

  assert.deepEqual(hits, [], `净室扫描检出本机/个人残留:\n${hits.join("\n")}`);
});
