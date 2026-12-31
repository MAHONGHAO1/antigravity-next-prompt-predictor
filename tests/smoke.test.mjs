import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  DEFAULT_QUICK_PHRASES,
  DEFAULT_STYLE_MEMORY_PATH,
  DEFAULT_UI_PREFS_PATH,
  DISTILL_SECTION_HEADER,
  FAST_TRACK_MODEL,
  GEMINI_MODEL,
  MAX_MEMORY_ENTRIES,
  MAX_PINNED_ENTRIES,
  PROJECT_ROOT,
  STEER_ACTIONS,
  appendPersonaRules,
  buildDialogueContextBlock,
  buildDomainOverlayBlock,
  buildLocalOpenLoopRadar,
  computeMemoryStats,
  createModelHealthTracker,
  deleteStyleMemory,
  detectDialogueDomains,
  distillPersonaSuggestions,
  ensurePersonaFile,
  extractAiClosingHook,
  extractLatestTurnExecutionSignals,
  extractRecentDialogueTurns,
  filterNovelPersonaRules,
  formatDomainLabels,
  formatWorkspaceGitLine,
  getTranscriptPath,
  inspectLatestTurnRadarInputs,
  inspectTranscriptSummary,
  inspectWorkspaceGitState,
  isPathInsideDir,
  listStyleMemoryEntries,
  listTopLevelConversations,
  loadStyleMemory,
  loadUiPrefs,
  mergeOpenLoopRadar,
  predictNextSentences,
  recordStyleMemory,
  redactSecrets,
  resolveEffectiveThinkingLevel,
  resolveMemoryPath,
  resolveOutboundProxyUrl,
  resolvePersonaPaths,
  resolvePrefsPath,
  retrieveRelevantMemory,
  saveUiPrefs,
  selectDistillationSamples,
  steerPromptText,
  supportsDualTrack,
  togglePinStyleMemory,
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

    // 多领域零延迟路由（单域命中、复合命中 engineering + media_content、通用回退与 overlay 拼装）
    const ossDomains = detectDialogueDomains({
      initialUserGoal: "优化开源项目 README 首屏文案，去掉 AI味，对标高星项目",
      aiClosingHook: "文档已更新完，要不要核对一下 CHANGELOG 和开源上手说明？",
      executionSignals: { touchedFiles: ["README.md", "CHANGELOG.md"], toolKinds: [] },
    });
    assert.deepEqual(ossDomains, ["oss_docs"]);
    assert.deepEqual(formatDomainLabels(ossDomains), ["开源文档"]);
    assert.ok(buildDomainOverlayBlock(ossDomains).includes("[开源文档审视]"));

    const researchDomains = detectDialogueDomains({
      initialUserGoal: "对比 VLA 与 SmolVLA 在 LIBERO 数据集上的微调基线和显存预算",
      aiClosingHook: "已完成消融实验假设和 A100 GPU 算力评估，要不要确定评测指标？",
    });
    assert.deepEqual(researchDomains, ["research_plan"]);
    assert.ok(buildDomainOverlayBlock(researchDomains).includes("[科研方案审视]"));

    const compositeDomains = detectDialogueDomains({
      initialUserGoal: "用 Remotion 写竖屏视频代码，修一下字幕转场和口播节奏的 bug",
      aiClosingHook: "已修复 Remotion 渲染 60fps 报错并调优了转场字幕与盲听节奏，要不要跑单测验证？",
      executionSignals: {
        touchedFiles: ["src/VideoScene.tsx"],
        toolKinds: ["修改文件", "执行命令"],
      },
    });
    assert.equal(compositeDomains.length, 2, "复合场景应最多命中 2 个领域");
    assert.ok(compositeDomains.includes("engineering"), "复合场景应命中 engineering");
    assert.ok(compositeDomains.includes("media_content"), "复合场景应命中 media_content");
    const compositeOverlay = buildDomainOverlayBlock(compositeDomains);
    assert.ok(compositeOverlay.includes("[代码研发审视]"));
    assert.ok(compositeOverlay.includes("[视频内容审视]"));

    const generalDomains = detectDialogueDomains({
      initialUserGoal: "明天下午三点开会聊聊下周安排",
      aiClosingHook: "好的，议程记下了。",
    });
    assert.deepEqual(generalDomains, ["general"]);
    assert.equal(buildDomainOverlayBlock(generalDomains), "");

    // 只读工作区 Git 态势探查（零路径/diff 泄露 + 点号分支名 + 未提交首仓 unborn + 相对路径防护 + 非 git 目录优雅返回 null）
    const tmpGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-git-"));
    const tmpUnbornGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-unborn-git-"));
    const tmpNonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-nongit-"));
    try {
      execFileSync("git", ["-C", tmpGitDir, "init"], { stdio: "ignore", windowsHide: true });
      execFileSync("git", ["-C", tmpGitDir, "checkout", "-b", "release/v0.6.0"], {
        stdio: "ignore",
        windowsHide: true,
      });
      execFileSync("git", ["-C", tmpGitDir, "config", "user.email", "test@example.com"], {
        stdio: "ignore",
        windowsHide: true,
      });
      execFileSync("git", ["-C", tmpGitDir, "config", "user.name", "TestUser"], {
        stdio: "ignore",
        windowsHide: true,
      });
      const committedFile = path.join(tmpGitDir, "committed.txt");
      fs.writeFileSync(committedFile, "SECRET_DIFF_COMMITTED_V1\n", "utf8");
      execFileSync("git", ["-C", tmpGitDir, "add", "committed.txt"], {
        stdio: "ignore",
        windowsHide: true,
      });
      execFileSync("git", ["-C", tmpGitDir, "commit", "-m", "initial commit"], {
        stdio: "ignore",
        windowsHide: true,
      });
      // 制造 1 个已修改文件 + 1 个未跟踪文件 -> dirtyCount === 2
      fs.writeFileSync(committedFile, "SECRET_DIFF_MODIFIED_V2\n", "utf8");
      const untrackedFile = path.join(tmpGitDir, "secret_untracked_file.mjs");
      fs.writeFileSync(untrackedFile, "export const secretBody = 123;\n", "utf8");

      const gitState = inspectWorkspaceGitState([untrackedFile]);
      assert.ok(gitState, "临时 git 仓库应返回有效态势对象");
      assert.equal(gitState.branch, "release/v0.6.0", "含点号分支名必须完整解析不被截断");
      assert.equal(gitState.dirtyCount, 2);
      assert.equal(gitState.ahead, 0);
      assert.equal(gitState.behind, 0);
      assert.deepEqual(
        Object.keys(gitState).sort(),
        ["ahead", "behind", "branch", "dirtyCount"],
        "gitState 只允许包含抽象统计字段，严禁附带原始路径或 diff"
      );
      const gitLine = formatWorkspaceGitLine(gitState);
      assert.ok(gitLine.includes("branch=release/v0.6.0"));
      assert.ok(gitLine.includes("未提交改动 2 个文件"));
      for (const leaked of [
        "secret_untracked_file",
        "committed.txt",
        "SECRET_DIFF",
        tmpGitDir,
      ]) {
        assert.ok(!JSON.stringify(gitState).includes(leaked), `gitState 不得泄露: ${leaked}`);
        assert.ok(!gitLine.includes(leaked), `gitLine 不得泄露: ${leaked}`);
      }

      // unborn 仓库（尚无任何 commit）必须正确解析分支名而非误判为 "No"
      execFileSync("git", ["-C", tmpUnbornGitDir, "init"], { stdio: "ignore", windowsHide: true });
      const unbornFile = path.join(tmpUnbornGitDir, "draft.txt");
      fs.writeFileSync(unbornFile, "hello", "utf8");
      const unbornState = inspectWorkspaceGitState([unbornFile]);
      assert.ok(unbornState && unbornState.branch && unbornState.branch !== "No");
      assert.equal(unbornState.dirtyCount, 1);

      const nonGitFile = path.join(tmpNonGitDir, "plain.txt");
      fs.writeFileSync(nonGitFile, "hello", "utf8");
      assert.equal(inspectWorkspaceGitState([nonGitFile]), null, "非 git 目录应优雅返回 null");
      assert.equal(inspectWorkspaceGitState(["src/core.mjs"]), null, "相对路径不得误解析到服务 cwd");
      assert.equal(inspectWorkspaceGitState([]), null, "空路径列表应优雅返回 null");
      assert.equal(
        inspectWorkspaceGitState([path.join(tmpNonGitDir, "missing", "nope.mjs")]),
        null,
        "不存在的路径应优雅返回 null"
      );
    } finally {
      fs.rmSync(tmpGitDir, { recursive: true, force: true });
      fs.rmSync(tmpUnbornGitDir, { recursive: true, force: true });
      fs.rmSync(tmpNonGitDir, { recursive: true, force: true });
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

    // PREDICTOR_DATA_DIR 统一目录解析（且单文件环境变量仍具更高优先级）
    const prevEnv = {
      PREDICTOR_DATA_DIR: process.env.PREDICTOR_DATA_DIR,
      PREDICTOR_PERSONA_PATH: process.env.PREDICTOR_PERSONA_PATH,
      PREDICTOR_PREFS_PATH: process.env.PREDICTOR_PREFS_PATH,
      PREDICTOR_MEMORY_PATH: process.env.PREDICTOR_MEMORY_PATH,
    };
    const unifiedDir = path.join(dataDir, "unified-sync");
    const overridePersona = path.join(dataDir, "override_persona.md");
    const overridePrefs = path.join(dataDir, "override_prefs.json");
    const overrideMemory = path.join(dataDir, "override_memory.jsonl");
    try {
      process.env.PREDICTOR_DATA_DIR = unifiedDir;
      delete process.env.PREDICTOR_PERSONA_PATH;
      delete process.env.PREDICTOR_PREFS_PATH;
      delete process.env.PREDICTOR_MEMORY_PATH;

      assert.equal(
        resolvePersonaPaths({ personaArg: path.join(dataDir, "cli_persona.md") }).personaPath,
        path.join(unifiedDir, "persona_prompt.md"),
        "PREDICTOR_DATA_DIR 应统一解析 persona_prompt.md"
      );
      assert.equal(
        resolvePrefsPath({ prefsArg: path.join(dataDir, "cli_prefs.json") }),
        path.join(unifiedDir, "ui_prefs.json"),
        "PREDICTOR_DATA_DIR 应统一解析 ui_prefs.json"
      );
      assert.equal(
        resolveMemoryPath({ memoryArg: path.join(dataDir, "cli_memory.jsonl") }),
        path.join(unifiedDir, "style_memory.jsonl"),
        "PREDICTOR_DATA_DIR 应统一解析 style_memory.jsonl"
      );

      process.env.PREDICTOR_PERSONA_PATH = overridePersona;
      process.env.PREDICTOR_PREFS_PATH = overridePrefs;
      process.env.PREDICTOR_MEMORY_PATH = overrideMemory;
      assert.equal(
        resolvePersonaPaths().personaPath,
        path.resolve(overridePersona),
        "PREDICTOR_PERSONA_PATH 单文件覆写必须高于 PREDICTOR_DATA_DIR"
      );
      assert.equal(
        resolvePrefsPath(),
        path.resolve(overridePrefs),
        "PREDICTOR_PREFS_PATH 单文件覆写必须高于 PREDICTOR_DATA_DIR"
      );
      assert.equal(
        resolveMemoryPath(),
        path.resolve(overrideMemory),
        "PREDICTOR_MEMORY_PATH 单文件覆写必须高于 PREDICTOR_DATA_DIR"
      );

      // Windows 兼容目录边界校验（isPathInsideDir + resolvePrefsPath / resolveMemoryPath 防兄弟目录前缀误判与大小写差异）
      delete process.env.PREDICTOR_DATA_DIR;
      delete process.env.PREDICTOR_PERSONA_PATH;
      delete process.env.PREDICTOR_PREFS_PATH;
      delete process.env.PREDICTOR_MEMORY_PATH;

      const repoConfigDir = path.resolve(PROJECT_ROOT, "config");
      const insideRepoConfigPersona = path.join(repoConfigDir, "persona_prompt.md");
      const siblingConfigDir = path.resolve(PROJECT_ROOT, "config-user");
      const siblingConfigPersona = path.join(siblingConfigDir, "persona_prompt.md");
      const escapedConfigPersona = path.join(
        repoConfigDir,
        "..",
        "config-user",
        "persona_prompt.md"
      );

      assert.equal(isPathInsideDir(insideRepoConfigPersona, repoConfigDir), true);
      assert.equal(isPathInsideDir(repoConfigDir, repoConfigDir), true);
      assert.equal(
        isPathInsideDir(siblingConfigPersona, repoConfigDir),
        false,
        "兄弟目录 config-user 不得被 startsWith 前缀误判为在 config 目录内"
      );
      assert.equal(isPathInsideDir(escapedConfigPersona, repoConfigDir), false);

      assert.equal(
        resolvePrefsPath({ personaPath: insideRepoConfigPersona }),
        DEFAULT_UI_PREFS_PATH,
        "repo config/ 内的默认模板画像应回落到 DEFAULT_UI_PREFS_PATH"
      );
      assert.equal(
        resolveMemoryPath({ personaPath: insideRepoConfigPersona }),
        DEFAULT_STYLE_MEMORY_PATH,
        "repo config/ 内的默认模板画像应回落到 DEFAULT_STYLE_MEMORY_PATH"
      );
      assert.equal(
        resolvePrefsPath({ personaPath: siblingConfigPersona }),
        path.join(siblingConfigDir, "ui_prefs.json"),
        "config-user/ 兄弟目录中的画像应将 ui_prefs.json 放在其同目录"
      );
      assert.equal(
        resolveMemoryPath({ personaPath: siblingConfigPersona }),
        path.join(siblingConfigDir, "style_memory.jsonl"),
        "config-user/ 兄弟目录中的画像应将 style_memory.jsonl 放在其同目录"
      );

      if (process.platform === "win32") {
        const swappedDriveRoot =
          PROJECT_ROOT[0] === PROJECT_ROOT[0].toUpperCase()
            ? PROJECT_ROOT[0].toLowerCase() + PROJECT_ROOT.slice(1)
            : PROJECT_ROOT[0].toUpperCase() + PROJECT_ROOT.slice(1);
        const mixedCaseInside = path.join(
          swappedDriveRoot,
          "CONFIG",
          "persona_prompt.md"
        );
        const mixedCaseSibling = path.join(
          swappedDriveRoot,
          "CONFIG-USER",
          "persona_prompt.md"
        );
        const otherDrive = PROJECT_ROOT[0].toUpperCase() === "Z" ? "Y:" : "Z:";

        assert.equal(
          isPathInsideDir(mixedCaseInside, repoConfigDir),
          true,
          "Windows 下盘符与目录名大小写差异仍应准确识别在 config 目录内"
        );
        assert.equal(
          isPathInsideDir(mixedCaseSibling, repoConfigDir),
          false,
          "Windows 下大写兄弟目录 CONFIG-USER 不得误判为在 config 内"
        );
        assert.equal(
          isPathInsideDir(
            path.join(`${otherDrive}${path.sep}`, "config", "persona_prompt.md"),
            repoConfigDir
          ),
          false,
          "Windows 下跨盘符路径不得误判为在 config 内"
        );
        assert.equal(
          resolvePrefsPath({ personaPath: mixedCaseInside }),
          DEFAULT_UI_PREFS_PATH
        );
        assert.equal(
          resolveMemoryPath({ personaPath: mixedCaseInside }),
          DEFAULT_STYLE_MEMORY_PATH
        );
        assert.equal(
          resolvePrefsPath({ personaPath: mixedCaseSibling }).toLowerCase(),
          path.join(siblingConfigDir, "ui_prefs.json").toLowerCase()
        );
        assert.equal(
          resolveMemoryPath({ personaPath: mixedCaseSibling }).toLowerCase(),
          path.join(siblingConfigDir, "style_memory.jsonl").toLowerCase()
        );
      }
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // prefs 持久化读写（含 thinkingLevel、lengthMode、dualTrack、新 6 键默认与旧版 v0.3.x 平滑升级）
    const defPrefs = loadUiPrefs(prefsPath);
    assert.equal(defPrefs.quickPhrases.length, 6);
    assert.equal(defPrefs.quickPhrases[0].label, "确认开工");
    assert.equal(defPrefs.quickPhrases[5].label, "先拷问方案");
    assert.equal(defPrefs.model, "gemini-4-hydrogen");
    assert.equal(defPrefs.thinkingLevel, "medium");
    assert.equal(defPrefs.lengthMode, "adaptive");
    assert.equal(defPrefs.dualTrack, true);
    assert.equal(supportsDualTrack("gemini-4-hydrogen"), true);
    assert.equal(supportsDualTrack(FAST_TRACK_MODEL), false);
    assert.equal(supportsDualTrack("gemini-3.1-flash-lite"), false);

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
      dualTrack: false,
      quickPhrases: [{ label: "跑单测", text: "跑一下单元测试并贴输出。" }],
    });
    assert.equal(savedPrefs.model, "gemini-4-neon");
    assert.equal(savedPrefs.thinkingLevel, "high");
    assert.equal(savedPrefs.lengthMode, "deep");
    assert.equal(savedPrefs.dualTrack, false);
    assert.equal(savedPrefs.quickPhrases[0].label, "跑单测");
    assert.equal(loadUiPrefs(prefsPath).model, "gemini-4-neon");
    assert.equal(loadUiPrefs(prefsPath).thinkingLevel, "high");
    assert.equal(loadUiPrefs(prefsPath).lengthMode, "deep");
    assert.equal(loadUiPrefs(prefsPath).dualTrack, false);

    // P2-4 回归：loadUiPrefs 与 loadStyleMemory 的 mtimeMs 缓存命中、克隆隔离及 save/record/delete 即时失效
    const cachePrefsPath = path.join(dataDir, "cache_ui_prefs.json");
    const cacheMemPath = path.join(dataDir, "cache_style_memory.jsonl");
    const resolvedCachePrefs = path.resolve(cachePrefsPath);
    const resolvedCacheMem = path.resolve(cacheMemPath);
    let prefsDiskReads = 0;
    let memDiskReads = 0;
    const origReadFileSync = fs.readFileSync;
    fs.readFileSync = function spyReadFileSync(filePath, ...rest) {
      if (typeof filePath === "string") {
        const resolved = path.resolve(filePath);
        if (resolved === resolvedCachePrefs) prefsDiskReads += 1;
        else if (resolved === resolvedCacheMem) memDiskReads += 1;
      }
      return origReadFileSync.call(this, filePath, ...rest);
    };
    try {
      saveUiPrefs(cachePrefsPath, {
        model: "gemini-4-hydrogen",
        thinkingLevel: "medium",
        lengthMode: "adaptive",
        dualTrack: true,
      });
      assert.equal(prefsDiskReads, 0);

      const loadedPrefs1 = loadUiPrefs(cachePrefsPath);
      assert.equal(prefsDiskReads, 1, "首次 loadUiPrefs 应读盘 1 次");
      // 篡改返回对象不得污染内部缓存
      loadedPrefs1.model = "mutated-model";
      loadedPrefs1.quickPhrases[0].label = "mutated-label";

      const loadedPrefs2 = loadUiPrefs(cachePrefsPath);
      assert.equal(prefsDiskReads, 1, "mtimeMs/size 未变时 loadUiPrefs 必须命中缓存不重复读盘");
      assert.equal(loadedPrefs2.model, "gemini-4-hydrogen");
      assert.equal(loadedPrefs2.quickPhrases[0].label, "确认开工");

      // saveUiPrefs 必须立即失效缓存，即使在同一毫秒内再次 loadUiPrefs 也能读到新值
      saveUiPrefs(cachePrefsPath, {
        model: "gemini-3.8-flash",
        lengthMode: "concise",
        dualTrack: false,
      });
      const loadedPrefs3 = loadUiPrefs(cachePrefsPath);
      assert.equal(prefsDiskReads, 2, "saveUiPrefs 失效缓存后首次 loadUiPrefs 应重新读盘");
      assert.equal(loadedPrefs3.model, "gemini-3.8-flash");
      assert.equal(loadedPrefs3.lengthMode, "concise");
      assert.equal(loadedPrefs3.dualTrack, false);

      const loadedPrefs4 = loadUiPrefs(cachePrefsPath);
      assert.equal(prefsDiskReads, 2, "新缓存建立后再次 loadUiPrefs 应继续命中缓存");
      assert.equal(loadedPrefs4.model, "gemini-3.8-flash");

      // 文件删除后应立刻清缓存回退默认
      fs.unlinkSync(cachePrefsPath);
      assert.equal(loadUiPrefs(cachePrefsPath).model, GEMINI_MODEL);

      // loadStyleMemory mtimeMs 缓存命中、克隆隔离与 record/delete 即时失效
      const cacheRec1 = recordStyleMemory(cacheMemPath, {
        conversationId: FIXTURE_IDS.mainReady,
        stepIndex: 1,
        outcome: "exact_hit",
        aiHook: "方案已出，是否直接改？",
        userReply: "缓存验证第一条：按最小方案改完跑单测。",
        domains: ["engineering"],
      });
      assert.equal(cacheRec1.recorded, true);
      assert.equal(memDiskReads, 1, "recordStyleMemory 后 computeMemoryStats 应从新文件读盘 1 次");

      const memLoad1 = loadStyleMemory(cacheMemPath);
      assert.equal(memDiskReads, 1, "未变更时 loadStyleMemory 必须命中 mtimeMs 缓存");
      assert.equal(memLoad1.length, 1);
      // 篡改返回数组与嵌套 domains 不得污染内部缓存
      memLoad1[0].userReply = "MUTATED_REPLY";
      memLoad1[0].domains.push("mutated_domain");
      memLoad1.push({ id: "fake", userReply: "fake" });

      const memLoad2 = loadStyleMemory(cacheMemPath);
      assert.equal(memDiskReads, 1, "克隆隔离校验期间仍应命中缓存");
      assert.equal(memLoad2.length, 1);
      assert.equal(memLoad2[0].userReply, "缓存验证第一条：按最小方案改完跑单测。");
      assert.deepEqual(memLoad2[0].domains, ["engineering"]);

      // recordStyleMemory 写入第二条后必须立即失效缓存并反映新条数
      const cacheRec2 = recordStyleMemory(cacheMemPath, {
        conversationId: FIXTURE_IDS.mainReady,
        stepIndex: 2,
        outcome: "self_written",
        aiHook: "测试已通过，是否提交？",
        userReply: "缓存验证第二条：贴一下 diff 清单再提交。",
        domains: ["engineering"],
      });
      assert.equal(cacheRec2.recorded, true);
      assert.equal(cacheRec2.stats.total, 2);
      assert.equal(memDiskReads, 2, "二次 recordStyleMemory 失效缓存后应重读新文件");
      assert.equal(loadStyleMemory(cacheMemPath).length, 2);
      assert.equal(memDiskReads, 2, "二次记录后再次 loadStyleMemory 应命中新缓存");

      // deleteStyleMemory 删除后必须立即失效缓存并反映删除结果
      const cacheDel = deleteStyleMemory(cacheMemPath, cacheRec1.entry.id);
      assert.equal(cacheDel.ok, true);
      assert.equal(cacheDel.stats.total, 1);
      assert.equal(memDiskReads, 3, "deleteStyleMemory 失效缓存后应重读新文件");
      const afterDelLoad = loadStyleMemory(cacheMemPath);
      assert.equal(memDiskReads, 3, "删除后再次 loadStyleMemory 应命中新缓存");
      assert.equal(afterDelLoad.length, 1);
      assert.equal(afterDelLoad[0].id, cacheRec2.entry.id);

      // 外部修改文件后 mtime/size 变化应自动失效缓存
      fs.appendFileSync(
        cacheMemPath,
        `${JSON.stringify({
          id: "m_ext_1",
          ts: new Date().toISOString(),
          convId: FIXTURE_IDS.mainReady,
          stepIndex: 3,
          outcome: "self_written",
          aiHook: "外部写入检查",
          userReply: "外部变更后应自动穿透缓存。",
          domains: ["engineering"],
          pinned: false,
        })}\n`,
        "utf8"
      );
      const afterExtLoad = loadStyleMemory(cacheMemPath);
      assert.equal(memDiskReads, 4, "外部修改文件后 stat 变化应自动触发重读");
      assert.equal(afterExtLoad.length, 2);

      fs.unlinkSync(cacheMemPath);
      assert.deepEqual(loadStyleMemory(cacheMemPath), []);
    } finally {
      fs.readFileSync = origReadFileSync;
    }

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

    // P1-2：降级回退结果（fallbackUsed=true）不得写入 predictionCache，避免阻断后续主模型恢复探测
    let degradedRetryCalls = 0;
    const retryAfterFallback = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: "gemini-4-neon",
      thinkingLevel: "high",
      quickPhrases: DEFAULT_QUICK_PHRASES,
      customTransport: async (...args) => {
        degradedRetryCalls += 1;
        return mockTransport(...args);
      },
    });
    assert.equal(retryAfterFallback.fromCache, false, "降级结果绝不得命中缓存");
    assert.equal(degradedRetryCalls, 2);

    // 非降级正常响应：同一请求模型与思考深度未强制刷新命中缓存，修改 quickPhrases 后失效
    const baseHealthyCalls = callCount;
    const healthyFirst = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: GEMINI_MODEL,
      thinkingLevel: "high",
      quickPhrases: DEFAULT_QUICK_PHRASES,
      customTransport: mockTransport,
    });
    assert.equal(healthyFirst.fallbackUsed, false);
    assert.equal(healthyFirst.fromCache, false);
    assert.equal(callCount, baseHealthyCalls + 1);

    const second = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: GEMINI_MODEL,
      thinkingLevel: "high",
      quickPhrases: DEFAULT_QUICK_PHRASES,
      customTransport: mockTransport,
    });
    assert.equal(second.fromCache, true);
    assert.equal(callCount, baseHealthyCalls + 1);

    // 修改 quickPhrases 后不得误命中旧缓存
    const afterPhraseChange = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: GEMINI_MODEL,
      thinkingLevel: "high",
      quickPhrases: [{ label: "只查日志", text: "先只读查日志定位根因，先别改代码。" }],
      customTransport: mockTransport,
    });
    assert.equal(afterPhraseChange.fromCache, false);
    assert.equal(callCount, baseHealthyCalls + 2);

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
    const beforeExpandCalls = callCount;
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
    assert.equal(callCount, beforeExpandCalls + 1);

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
    assert.equal(callCount, beforeExpandCalls + 2);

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

    // v0.6.0 记忆钉选/取消钉选（超 60 条淘汰保护 + 12 条上限护栏）、删除、列表排序与中文同义词混合召回
    const pinMemPath = path.join(dataDir, "pin_memory.jsonl");
    const goldenRec = recordStyleMemory(pinMemPath, {
      conversationId: FIXTURE_IDS.mainReady,
      stepIndex: 1,
      outcome: "self_written",
      aiHook: "架构已调整完，是否继续？",
      userReply: "黄金样本：先复现根因并贴出实测日志，再决定怎么改。",
      domains: ["engineering"],
    });
    assert.equal(goldenRec.recorded, true);
    const pinFirst = togglePinStyleMemory(pinMemPath, goldenRec.entry.id);
    assert.equal(pinFirst.ok, true);
    assert.equal(pinFirst.pinned, true);

    const regularIds = [];
    for (let idx = 2; idx <= 66; idx++) {
      const r = recordStyleMemory(pinMemPath, {
        conversationId: FIXTURE_IDS.mainReady,
        stepIndex: idx,
        outcome: "exact_hit",
        aiHook: `阶段 ${idx} 完成，是否推进？`,
        userReply: `常规历史指令 #${idx}，按最小方案推进当前阶段。`,
        domains: ["engineering"],
      });
      regularIds.push(r.entry.id);
    }
    const afterPrune = loadStyleMemory(pinMemPath);
    assert.equal(afterPrune.length, MAX_MEMORY_ENTRIES, "总记忆条数应裁剪为 60 条");
    assert.ok(
      afterPrune.some((e) => e.id === goldenRec.entry.id && e.pinned === true),
      "钉选的黄金样本即使最老也必须在 >60 条滚动淘汰中存活"
    );

    const listedBeforeMax = listStyleMemoryEntries(pinMemPath, 25);
    assert.equal(listedBeforeMax[0].id, goldenRec.entry.id, "listStyleMemoryEntries 必须将钉选条目置顶");
    assert.equal(listedBeforeMax[0].pinned, true);
    assert.ok(
      listedBeforeMax[1].userReply.includes("#66") && listedBeforeMax[2].userReply.includes("#65"),
      "非钉选条目必须按最新倒序排列"
    );

    // 钉选满 12 条上限测试
    const liveRegular = afterPrune.filter((e) => !e.pinned);
    for (let k = 0; k < MAX_PINNED_ENTRIES - 1; k++) {
      const pRes = togglePinStyleMemory(pinMemPath, liveRegular[k].id);
      assert.equal(pRes.ok, true);
      assert.equal(pRes.pinned, true);
    }
    assert.equal(computeMemoryStats(pinMemPath).pinnedCount, MAX_PINNED_ENTRIES);
    const pinOverLimit = togglePinStyleMemory(
      pinMemPath,
      liveRegular[MAX_PINNED_ENTRIES - 1].id
    );
    assert.equal(pinOverLimit.ok, false, "超过 12 条钉选上限必须被拒绝");
    assert.ok(pinOverLimit.error.includes(`最多钉选 ${MAX_PINNED_ENTRIES} 条`));

    // 取消钉选后恢复可钉选 + deleteStyleMemory 删除生效
    const unpinRes = togglePinStyleMemory(pinMemPath, goldenRec.entry.id);
    assert.equal(unpinRes.ok, true);
    assert.equal(unpinRes.pinned, false);
    assert.equal(computeMemoryStats(pinMemPath).pinnedCount, MAX_PINNED_ENTRIES - 1);
    const repinRes = togglePinStyleMemory(
      pinMemPath,
      liveRegular[MAX_PINNED_ENTRIES - 1].id
    );
    assert.equal(repinRes.ok, true);
    assert.equal(repinRes.pinned, true);

    const delOk = deleteStyleMemory(pinMemPath, goldenRec.entry.id);
    assert.equal(delOk.ok, true);
    assert.equal(loadStyleMemory(pinMemPath).length, MAX_MEMORY_ENTRIES - 1);
    assert.equal(
      loadStyleMemory(pinMemPath).some((e) => e.id === goldenRec.entry.id),
      false
    );
    assert.equal(deleteStyleMemory(pinMemPath, "nonexistent_id").ok, false);

    // 连续 recordStyleMemory({ pinned: true }) 超过 12 条时，裁剪必须降级旧钉选保证 pinnedCount <= 12
    const overPinMemPath = path.join(dataDir, "over_pin_memory.jsonl");
    for (let p = 1; p <= MAX_PINNED_ENTRIES + 3; p++) {
      recordStyleMemory(overPinMemPath, {
        conversationId: FIXTURE_IDS.mainReady,
        stepIndex: 100 + p,
        outcome: "self_written",
        aiHook: `轮次 ${p} 完成`,
        userReply: `直接写入的钉选黄金样本 #${p}，保持边界清晰。`,
        pinned: true,
      });
    }
    assert.equal(
      computeMemoryStats(overPinMemPath).pinnedCount,
      MAX_PINNED_ENTRIES,
      "即使多次 recordStyleMemory({ pinned: true })，pinnedCount 也不得超过 12"
    );

    // 中文概念同义词混合召回：“别堆术语”与带空格的“AI 味 / 说人话”零 2-gram 重合但必须精准召回
    const synMemPath = path.join(dataDir, "synonym_memory.jsonl");
    recordStyleMemory(synMemPath, {
      conversationId: FIXTURE_IDS.mainReady,
      stepIndex: 1,
      outcome: "self_written",
      aiHook: "这一段我整理好了。",
      userReply: "AI 味太重，说人话重写一版。",
      domains: ["oss_docs"],
    });
    recordStyleMemory(synMemPath, {
      conversationId: FIXTURE_IDS.mainReady,
      stepIndex: 2,
      outcome: "self_written",
      aiHook: "这一段我整理好了。",
      userReply: "直接提交分支准备发版。",
      domains: ["engineering"],
    });
    recordStyleMemory(synMemPath, {
      conversationId: FIXTURE_IDS.mainReady,
      stepIndex: 3,
      outcome: "self_written",
      aiHook: "这一段我整理好了。",
      userReply: "确认按推荐直接开工。",
      domains: ["engineering"],
    });
    const synRecalled = retrieveRelevantMemory(synMemPath, {
      aiHook: "这是详细说明。",
      currentContext: "别堆术语，通俗直白一点",
      limit: 2,
    });
    assert.ok(
      synRecalled[0].userReply.includes("说人话") && synRecalled[0].userReply.includes("AI 味"),
      `中文同义词混合召回应命中“说人话/AI 味”，实际命中: ${synRecalled[0]?.userReply}`
    );

    // track="fast" 快速轨强制使用 FAST_TRACK_MODEL (gemini-3.5-flash-lite) + minimal 思考，并注入 <domain_focus>
    const fastDomainConvId = "66666666-6666-4666-8666-666666666666";
    const fastDomainPath = getTranscriptPath(fastDomainConvId, brainDir);
    fs.mkdirSync(path.dirname(fastDomainPath), { recursive: true });
    fs.writeFileSync(
      fastDomainPath,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: "<USER_REQUEST>\n用 Remotion 写竖屏视频代码，修一下字幕转场和口播节奏的 bug\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "正在修复",
          tool_calls: [
            { name: "edit_file", args: { Path: "/workspace/src/VideoScene.tsx" } },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "已修复 Remotion 渲染 60fps 报错并调优了转场字幕与盲听节奏，要不要跑单测验证？",
        }),
      ].join("\n"),
      "utf8"
    );
    let fastTransportMeta = null;
    let fastPromptSeen = "";
    const fastRes = await predictNextSentences({
      conversationId: fastDomainConvId,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      model: "gemini-4-hydrogen",
      thinkingLevel: "high",
      track: "fast",
      customTransport: async (_endpoint, body, usedModel, meta = {}) => {
        fastTransportMeta = {
          usedModel,
          api: meta.api,
          thinkingLevel:
            body?.generation_config?.thinking_level ||
            body?.generationConfig?.thinkingConfig?.thinkingLevel ||
            "",
        };
        fastPromptSeen =
          typeof body?.input === "string"
            ? body.input
            : body?.contents?.[0]?.parts?.[0]?.text || "";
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
                      scene: "verify_or_probe",
                      candidates: [
                        { tag: "跑单测", text: "跑一遍 Remotion 渲染单测并把真实日志贴出来。" },
                        { tag: "审盲听", text: "导出 10 秒竖屏片段，我先盲听核对字幕和口播衔接。" },
                        { tag: "控范围", text: "只动 VideoScene.tsx 这一处转场逻辑，别改全局样式。" },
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
    assert.equal(fastTransportMeta.usedModel, FAST_TRACK_MODEL);
    assert.equal(fastTransportMeta.thinkingLevel, "minimal");
    assert.equal(fastRes.track, "fast");
    assert.equal(fastRes.requestedModel, FAST_TRACK_MODEL);
    assert.equal(fastRes.model, FAST_TRACK_MODEL);
    assert.equal(fastRes.thinkingLevel, "minimal");
    assert.equal(fastRes.effectiveThinkingLevel, "minimal");
    assert.ok(fastPromptSeen.includes("<domain_focus"), "track=fast 必须注入 <domain_focus> 领域提示块");
    assert.ok(fastRes.domains.includes("engineering"));
    assert.ok(fastRes.domains.includes("media_content"));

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

test("4. 打包后 dist/server.cjs MCP stdio 握手、9 工具 <=64 字符、APP_ONLY 隔离、radar、lastDistilledAt 与 app_apply_persona_rules", async () => {
  const brainDir = createFixtureBrainDir();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-mcp-data-"));
  const radarWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-mcp-radar-"));
  const distServer = path.join(PROJECT_ROOT, "dist", "server.cjs");
  const distHtml = path.join(PROJECT_ROOT, "dist", "app.html");
  const defaultPersona = path.join(PROJECT_ROOT, "config", "persona_prompt.md");

  assert.ok(fs.existsSync(distServer), "dist/server.cjs 应已构建");
  assert.ok(fs.existsSync(distHtml), "dist/app.html 应已构建");

  const realEditedFile = path.join(radarWorkDir, "src", "radar_target.mjs");
  fs.mkdirSync(path.dirname(realEditedFile), { recursive: true });
  fs.writeFileSync(realEditedFile, "export const ok = true;\n", "utf8");
  const radarConvId = "77777777-7777-4777-8777-777777777777";
  const radarTranscriptPath = getTranscriptPath(radarConvId, brainDir);
  fs.mkdirSync(path.dirname(radarTranscriptPath), { recursive: true });
  fs.writeFileSync(
    radarTranscriptPath,
    [
      JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-12-25T07:00:00.000Z",
        content: "<USER_REQUEST>\n修一下雷达目标模块\n</USER_REQUEST>",
      }),
      JSON.stringify({
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-25T07:00:05.000Z",
        content: "正在修改文件",
        tool_calls: [
          { name: "edit_file", args: { Path: realEditedFile } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-25T07:00:10.000Z",
        content: "已修改 radar_target.mjs。",
      }),
    ].join("\n"),
    "utf8"
  );

  const client = new Client(
    { name: "npp-offline-smoke", version: "0.7.0" },
    { capabilities: {} }
  );
  const personaFile = path.join(dataDir, "persona_prompt.md");
  const transport = new StdioClientTransport({
    command: "node",
    args: [
      distServer,
      `--app-html=${distHtml}`,
      `--persona=${personaFile}`,
      `--default-persona=${defaultPersona}`,
      `--prefs=${path.join(dataDir, "ui_prefs.json")}`,
      `--brain-dir=${brainDir}`,
    ],
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: "",
      ANTIGRAVITY_CSRF_TOKEN: "",
      PREDICTOR_DATA_DIR: "",
      PREDICTOR_PERSONA_PATH: "",
      PREDICTOR_PREFS_PATH: "",
      PREDICTOR_MEMORY_PATH: "",
    },
  });

  await client.connect(transport);
  try {
    const toolsRes = await client.listTools();
    assert.equal(toolsRes.tools.length, 9, "v0.7.0 应精确注册 9 个 MCP 工具");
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
      "app_manage_memory",
      "app_steer_prompt",
      "app_distill_persona",
      "app_apply_persona_rules",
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
    assert.equal("radar" in (openRes.structuredContent || {}), true, "open_panel 应返回 radar 字段");
    assert.equal(openRes.structuredContent?.dualTrack, true);
    assert.equal(openRes.structuredContent?.fastTrackModel, FAST_TRACK_MODEL);
    assert.equal(openRes.structuredContent?.prefs?.quickPhrases?.length, 6);
    assert.equal(
      typeof openRes.structuredContent?.memoryStats?.canDistill,
      "boolean"
    );
    assert.equal(
      fs.existsSync(personaFile),
      true,
      "首次调用 open_panel 后应自动引导生成持久化画像文件"
    );

    // 指定含未验证改动的会话调用 open_panel，验证 0ms 本地闭环雷达与 file:// 侧栏 URI
    const openRadarRes = await client.callTool({
      name: "open_panel",
      arguments: { conversationId: radarConvId },
    });
    assert.equal(Boolean(openRadarRes.isError), false);
    const openRadar = openRadarRes.structuredContent?.radar;
    assert.ok(openRadar, "含编辑未跑测的会话应返回非空 radar");
    assert.equal(openRadar.severity, "warn");
    assert.equal(openRadar.badge, "未跑测");
    assert.equal(openRadar.primaryFileLabel, "src/radar_target.mjs");
    assert.ok(
      typeof openRadar.primaryFileUri === "string" &&
        openRadar.primaryFileUri.startsWith("file://")
    );

    const savedDistillTs = "2026-12-25T10:30:00.000Z";
    const saveRes = await client.callTool({
      name: "app_save_prefs",
      arguments: {
        model: "gemini-3.5-flash-lite",
        lengthMode: "deep",
        dualTrack: false,
        lastDistilledAt: savedDistillTs,
        quickPhrases: [
          { label: "继续", text: "继续" },
          { label: "跑全量", text: "跑一下全量测试。" },
        ],
      },
    });
    assert.equal(Boolean(saveRes.isError), false);
    assert.equal(saveRes.structuredContent?.prefs?.model, "gemini-3.5-flash-lite");
    assert.equal(saveRes.structuredContent?.prefs?.lengthMode, "deep");
    assert.equal(saveRes.structuredContent?.prefs?.dualTrack, false);
    assert.equal(saveRes.structuredContent?.prefs?.lastDistilledAt, savedDistillTs);

    const fbRes1 = await client.callTool({
      name: "app_record_feedback",
      arguments: {
        conversationId: FIXTURE_IDS.mainReady,
        stepIndex: 10,
        outcome: "exact_hit",
        aiHook: "方案就绪，是否开干？",
        userReply: "确认，直接按推荐方案落地并跑测试。",
      },
    });
    assert.equal(Boolean(fbRes1.isError), false);
    assert.equal(fbRes1.structuredContent?.memoryStats?.exactHits, 1);

    const fbRes2 = await client.callTool({
      name: "app_record_feedback",
      arguments: {
        conversationId: FIXTURE_IDS.mainReady,
        stepIndex: 12,
        outcome: "self_written",
        aiHook: "文案写完了，请看。",
        userReply: "太绕了，用人话精简成 3 条要点。",
      },
    });
    assert.equal(Boolean(fbRes2.isError), false);

    const listMemRes = await client.callTool({
      name: "app_manage_memory",
      arguments: { action: "list" },
    });
    assert.equal(Boolean(listMemRes.isError), false);
    assert.equal(listMemRes.structuredContent?.kind, "memory_list");
    assert.equal(listMemRes.structuredContent?.ok, true);
    const memEntries = listMemRes.structuredContent?.entries || [];
    assert.equal(memEntries.length, 2);
    const olderEntry = memEntries.find((e) => e.userReply.includes("推荐方案"));
    const newerEntry = memEntries.find((e) => e.userReply.includes("精简成 3 条"));
    assert.ok(olderEntry && newerEntry);

    // 钉选较早条目 -> 必须置顶且 pinnedCount === 1
    const pinMemRes = await client.callTool({
      name: "app_manage_memory",
      arguments: { action: "pin", id: olderEntry.id },
    });
    assert.equal(Boolean(pinMemRes.isError), false);
    assert.equal(pinMemRes.structuredContent?.ok, true);
    assert.equal(pinMemRes.structuredContent?.entries?.[0]?.id, olderEntry.id);
    assert.equal(pinMemRes.structuredContent?.entries?.[0]?.pinned, true);
    assert.equal(pinMemRes.structuredContent?.memoryStats?.pinnedCount, 1);

    // 删除另一条记忆 -> 仅剩已钉选条目
    const delMemRes = await client.callTool({
      name: "app_manage_memory",
      arguments: { action: "delete", id: newerEntry.id },
    });
    assert.equal(Boolean(delMemRes.isError), false);
    assert.equal(delMemRes.structuredContent?.ok, true);
    assert.equal(delMemRes.structuredContent?.entries?.length, 1);
    assert.equal(delMemRes.structuredContent?.entries?.[0]?.id, olderEntry.id);
    assert.equal(delMemRes.structuredContent?.memoryStats?.total, 1);

    // app_apply_persona_rules：原子追加去重 + 更新 lastDistilledAt 与 memoryStats
    const personaBeforeApply = fs.readFileSync(personaFile, "utf8").replace(/\s+$/, "");
    const applyRes1 = await client.callTool({
      name: "app_apply_persona_rules",
      arguments: {
        rules: [
          "涉及跨文件修改前先列最小影响面清单再开工。",
          "涉及跨文件修改前先列最小影响面清单再开工。",
          "所有接口回归验收必须附真实命令行通过日志。",
        ],
      },
    });
    assert.equal(Boolean(applyRes1.isError), false);
    assert.equal(applyRes1.structuredContent?.kind, "persona_rules_applied");
    assert.equal(applyRes1.structuredContent?.addedCount, 2);
    assert.equal(applyRes1.structuredContent?.skippedCount, 1);
    assert.equal(applyRes1.structuredContent?.addedRules?.length, 2);
    assert.equal(applyRes1.structuredContent?.memoryStats?.total, 1);
    assert.equal(applyRes1.structuredContent?.memoryStats?.newSinceDistill, 0);

    const personaAfterApply = fs.readFileSync(personaFile, "utf8");
    assert.ok(
      personaAfterApply.startsWith(personaBeforeApply),
      "app_apply_persona_rules 必须逐字节保留原有画像正文"
    );
    assert.ok(personaAfterApply.includes(DISTILL_SECTION_HEADER));
    assert.ok(personaAfterApply.includes("- 涉及跨文件修改前先列最小影响面清单再开工。"));
    assert.ok(personaAfterApply.includes("- 所有接口回归验收必须附真实命令行通过日志。"));

    const applyResDup = await client.callTool({
      name: "app_apply_persona_rules",
      arguments: {
        rules: ["涉及跨文件修改前先列最小影响面清单再开工。"],
      },
    });
    assert.equal(Boolean(applyResDup.isError), false);
    assert.equal(applyResDup.structuredContent?.addedCount, 0);
    assert.equal(applyResDup.structuredContent?.skippedCount, 1);

    // P2-4：app_apply_persona_rules 传空 rules 数组不得推进 lastDistilledAt
    const prefsBeforeEmptyApply = (
      await client.callTool({ name: "app_poll_state", arguments: {} })
    ).structuredContent?.prefs?.lastDistilledAt;
    const applyResEmpty = await client.callTool({
      name: "app_apply_persona_rules",
      arguments: { rules: [] },
    });
    assert.equal(Boolean(applyResEmpty.isError), false);
    assert.equal(applyResEmpty.structuredContent?.addedCount, 0);
    assert.equal(applyResEmpty.structuredContent?.skippedCount, 0);

    const pollRes = await client.callTool({ name: "app_poll_state", arguments: {} });
    assert.equal(pollRes.structuredContent?.dualTrack, false);
    assert.equal(pollRes.structuredContent?.prefs?.dualTrack, false);
    assert.equal(pollRes.structuredContent?.prefs?.model, "gemini-3.5-flash-lite");
    assert.equal(pollRes.structuredContent?.prefs?.lengthMode, "deep");
    assert.equal(pollRes.structuredContent?.prefs?.quickPhrases?.[1]?.label, "跑全量");
    assert.equal(
      pollRes.structuredContent?.prefs?.lastDistilledAt,
      prefsBeforeEmptyApply,
      "空 rules 调用不得推进 lastDistilledAt"
    );
    assert.equal(pollRes.structuredContent?.memoryStats?.total, 1);
    assert.equal(pollRes.structuredContent?.memoryStats?.pinnedCount, 1);
    assert.equal(pollRes.structuredContent?.memoryStats?.newSinceDistill, 0);
  } finally {
    await client.close();
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(radarWorkDir, { recursive: true, force: true });
  }
});

test("4b. v0.7.0 model-health 分级熔断冷却、级联重排、时间推进自动恢复与手动清冷却", () => {
  let now = 1_000_000;
  const tracker = createModelHealthTracker({ nowFn: () => now });

  // 1) 首次 timeout / 429 / 503 -> 3 分钟（180_000ms）软冷却
  const t1 = tracker.recordFailure("gemini-4-neon", "interactions", {
    isTimeout: true,
  });
  assert.equal(t1.cooling, true);
  assert.equal(t1.consecutiveFailures, 1);
  assert.equal(t1.remainingMs, 180_000);

  const f429 = tracker.recordFailure("gemini-4-argon", "interactions", {
    statusCode: 429,
  });
  assert.equal(f429.remainingMs, 180_000);

  const f503 = tracker.recordFailure("gemini-4-carbon", "interactions", {
    statusCode: 503,
  });
  assert.equal(f503.remainingMs, 180_000);

  // 2) 连续第 2 次失败 -> 10 分钟（600_000ms）冷却
  const t2 = tracker.recordFailure("gemini-4-neon", "interactions", {
    statusCode: 503,
  });
  assert.equal(t2.consecutiveFailures, 2);
  assert.equal(t2.remainingMs, 600_000);

  // 3) HTTP 404 或 interactions HTTP 400 -> 15 分钟（900_000ms）硬冷却
  const f404 = tracker.recordFailure("gemini-removed", "generateContent", {
    statusCode: 404,
  });
  assert.equal(f404.remainingMs, 900_000);
  const f400 = tracker.recordFailure("gemini-4-carbon", "interactions", {
    statusCode: 400,
  });
  assert.equal(f400.remainingMs, 900_000);

  // 4) prioritizeCascade 将冷却首选项移到健康项之后，永不删除，且标记 bypassedPrimary: true
  const cascade = [
    { model: "gemini-4-neon", api: "interactions" },
    { model: "gemini-4-hydrogen", api: "generateContent" },
    { model: "gemini-3.8-flash", api: "generateContent" },
  ];
  const reordered = tracker.prioritizeCascade(cascade);
  assert.equal(reordered.bypassedPrimary, true);
  assert.ok(reordered.bypassReason.length > 0);
  assert.equal(reordered.ordered.length, 3, "冷却项必须保留作兜底，严禁删除");
  assert.deepEqual(
    reordered.ordered.map((x) => `${x.model}:${x.api}`),
    [
      "gemini-4-hydrogen:generateContent",
      "gemini-3.8-flash:generateContent",
      "gemini-4-neon:interactions",
    ]
  );

  // 全部都在冷却时：bypassedPrimary=false 且保留所有尝试
  const allCoolingCascade = [
    { model: "gemini-4-neon", api: "interactions" },
    { model: "gemini-4-argon", api: "interactions" },
  ];
  const allCooling = tracker.prioritizeCascade(allCoolingCascade);
  assert.equal(allCooling.bypassedPrimary, false);
  assert.equal(allCooling.ordered.length, 2);

  // 5) 时间推进越过冷却窗口后自动恢复
  now += 600_001;
  assert.equal(tracker.isCooling("gemini-4-neon", "interactions"), false);
  const afterExpire = tracker.prioritizeCascade(cascade);
  assert.equal(afterExpire.bypassedPrimary, false);
  assert.equal(afterExpire.ordered[0].model, "gemini-4-neon");

  // 6) recordSuccess 清零连败计数，下次失败重新回到 3 分钟软冷却
  const okRec = tracker.recordSuccess("gemini-4-neon", "interactions", 380);
  assert.equal(okRec.consecutiveFailures, 0);
  assert.equal(okRec.cooling, false);
  assert.equal(okRec.lastLatencyMs, 380);
  const freshFail = tracker.recordFailure("gemini-4-neon", "interactions", {
    statusCode: 429,
  });
  assert.equal(freshFail.consecutiveFailures, 1);
  assert.equal(freshFail.remainingMs, 180_000);

  // 7) P2-2：非冷却类错误（cooldownMs === 0，如 401/403 或 generateContent 400）绝不清空既有冷却态或递增连败计数
  const beforeNonCooldown = tracker.getCooldownState("gemini-4-neon", "interactions");
  const after401 = tracker.recordFailure("gemini-4-neon", "interactions", {
    statusCode: 401,
  });
  assert.equal(after401.cooling, true, "HTTP 401 不得抹除活跃冷却状态");
  assert.equal(after401.cooldownUntil, beforeNonCooldown.cooldownUntil);
  assert.equal(after401.consecutiveFailures, beforeNonCooldown.consecutiveFailures);

  const afterGen400 = tracker.recordFailure("gemini-4-neon", "interactions", {
    statusCode: 403,
  });
  assert.equal(afterGen400.cooling, true);
  assert.equal(afterGen400.consecutiveFailures, beforeNonCooldown.consecutiveFailures);

  // 8) clearModelCooldown 立即清除同一模型在所有 API 协议下的冷却
  tracker.recordFailure("gemini-4-neon", "generateContent", { statusCode: 503 });
  assert.equal(tracker.isCooling("gemini-4-neon", "interactions"), true);
  assert.equal(tracker.isCooling("gemini-4-neon", "generateContent"), true);
  const clearedCount = tracker.clearModelCooldown("gemini-4-neon");
  assert.equal(clearedCount, 2);
  assert.equal(tracker.isCooling("gemini-4-neon", "interactions"), false);
  assert.equal(tracker.isCooling("gemini-4-neon", "generateContent"), false);
});

test("4c. v0.7.0 transcript 执行信号/缓存读尾与 context-intel 闭环雷达规则及融合", () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-radar-unit-"));
  try {
    const editedAbs1 = path.join(workDir, "src", "engine.mjs");
    const editedAbs2 = path.join(workDir, "src", "helper.mjs");
    const envSecretAbs = path.join(workDir, ".env.local");
    fs.mkdirSync(path.dirname(editedAbs1), { recursive: true });
    fs.writeFileSync(editedAbs1, "export const a = 1;\n", "utf8");
    fs.writeFileSync(editedAbs2, "export const b = 2;\n", "utf8");
    fs.writeFileSync(envSecretAbs, "SECRET_TOKEN=123\n", "utf8");

    // 1) editedFiles vs touchedFiles、ranVerifyCommand 布尔判定与零命令原文/路径泄露
    const buildSteps = (cmdLine) => [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\n检查并修复 engine\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "执行工具中",
        tool_calls: [
          { name: "read_file", args: { Path: path.join(workDir, "docs", "notes.md") } },
          { name: "edit_file", args: { Path: editedAbs1 } },
          { name: "write_file", args: { Path: editedAbs2 } },
          { name: "edit_file", args: { Path: envSecretAbs } },
          { name: "run_command", args: { CommandLine: cmdLine } },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "已完成修改，要不要现在跑回归？",
      },
    ];

    const sigGitStatus = extractLatestTurnExecutionSignals(
      buildSteps("git status --short && echo SECRET_RAW_CMD_XYZ")
    );
    assert.deepEqual(sigGitStatus.editedFiles, ["src/engine.mjs", "src/helper.mjs"]);
    assert.deepEqual(sigGitStatus.touchedFiles, [
      "docs/notes.md",
      "src/engine.mjs",
      "src/helper.mjs",
    ]);
    assert.equal(sigGitStatus.ranVerifyCommand, false, "git status 不应误判为验证命令");

    // 零命令原文泄露 + 非枚举 _editedRawPathsForUiOnly 对 JSON.stringify 不可见
    const serialized = JSON.stringify(sigGitStatus);
    assert.ok(!serialized.includes("git status"));
    assert.ok(!serialized.includes("SECRET_RAW_CMD_XYZ"));
    assert.ok(!serialized.includes("_editedRawPathsForUiOnly"));
    assert.ok(!serialized.includes(editedAbs1));
    assert.ok(!serialized.includes(".env"));
    assert.equal(Object.keys(sigGitStatus).includes("_editedRawPathsForUiOnly"), false);
    assert.deepEqual(sigGitStatus._editedRawPathsForUiOnly, [editedAbs2, editedAbs1]);
    assert.ok(
      !sigGitStatus._editedRawPathsForUiOnly.some((p) => p.includes(".env")),
      "敏感文件绝不得进入 _editedRawPathsForUiOnly"
    );

    for (const verifyCmd of [
      "npm test -- --reporter=spec",
      "npm.cmd test",
      "pnpm.cmd build",
      "pytest -q tests/test_core.py",
      "node --test tests/smoke.test.mjs",
      "node --check src/core.mjs",
      "dotnet test",
      "python -m unittest discover",
      "git status && pytest -q",
    ]) {
      const sig = extractLatestTurnExecutionSignals(buildSteps(verifyCmd));
      assert.equal(sig.ranVerifyCommand, true, `应识别验证命令: ${verifyCmd}`);
      assert.ok(!JSON.stringify(sig).includes(verifyCmd));
    }

    // P2-3：commit message 或普通字符串里提及工具名不得误判为验证命令
    for (const nonVerifyCmd of [
      'git commit -m "fix pytest"',
      'echo "npm test"',
      "git log --grep=vitest",
    ]) {
      const sig = extractLatestTurnExecutionSignals(buildSteps(nonVerifyCmd));
      assert.equal(
        sig.ranVerifyCommand,
        false,
        `非验证命令不得误判为 ranVerifyCommand=true: ${nonVerifyCmd}`
      );
    }

    // 2) inspectLatestTurnRadarInputs 缓存命中、克隆隔离与零泄露
    const radarTranscript = path.join(workDir, "radar_cache.jsonl");
    fs.writeFileSync(
      radarTranscript,
      buildSteps("git status && echo TOP_SECRET_CMD_999")
        .map((s) => JSON.stringify(s))
        .join("\n"),
      "utf8"
    );
    const resolvedRadarTranscript = path.resolve(radarTranscript);
    let openCalls = 0;
    const origOpenSync = fs.openSync;
    fs.openSync = function spyOpenSync(p, ...rest) {
      if (typeof p === "string" && path.resolve(p) === resolvedRadarTranscript) {
        openCalls += 1;
      }
      return origOpenSync.call(this, p, ...rest);
    };
    try {
      const inp1 = inspectLatestTurnRadarInputs(radarTranscript);
      assert.equal(openCalls, 1, "首次 inspectLatestTurnRadarInputs 应读盘 1 次");
      assert.equal(inp1.executionSignals.ranVerifyCommand, false);
      assert.ok(inp1.aiClosingHook.includes("要不要现在跑回归"));
      assert.ok(!JSON.stringify(inp1).includes("TOP_SECRET_CMD_999"));
      assert.ok(!JSON.stringify(inp1).includes(editedAbs1));

      // 篡改返回值不得污染缓存
      inp1.executionSignals.editedFiles.push("mutated.mjs");
      const inp2 = inspectLatestTurnRadarInputs(radarTranscript);
      assert.equal(openCalls, 1, "文件未变时应 100% 命中缓存且零磁盘 open");
      assert.deepEqual(inp2.executionSignals.editedFiles, [
        "src/engine.mjs",
        "src/helper.mjs",
      ]);

      // 追加含 npm test 的新轮次应失效缓存并更新信号
      fs.appendFileSync(
        radarTranscript,
        `\n${JSON.stringify({
          step_index: 3,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: "<USER_REQUEST>\n跑一下测试\n</USER_REQUEST>",
        })}\n${JSON.stringify({
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "跑测试中",
          tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }],
        })}\n${JSON.stringify({
          step_index: 5,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "全部通过。",
        })}`,
        "utf8"
      );
      const inp3 = inspectLatestTurnRadarInputs(radarTranscript);
      assert.equal(openCalls, 2, "文件变更后应重新读尾");
      assert.equal(inp3.executionSignals.ranVerifyCommand, true);
      assert.equal(inp3.aiClosingHook, "全部通过。");
    } finally {
      fs.openSync = origOpenSync;
    }

    // 3) buildLocalOpenLoopRadar 优先级分支 + primaryFileLabel / primaryFileUri
    assert.equal(
      buildLocalOpenLoopRadar({ turnStatus: "empty", executionSignals: sigGitStatus }),
      null
    );
    assert.equal(
      buildLocalOpenLoopRadar({
        executionSignals: {
          editedFiles: [],
          hadToolError: false,
          hasPendingSteps: false,
          ranVerifyCommand: false,
        },
        aiClosingHook: "已处理完毕。",
        turnStatus: "ready",
      }),
      null
    );

    // 优先级 1: tool error > edited without verify > pending steps > closing question
    const rErr = buildLocalOpenLoopRadar({
      executionSignals: {
        editedFiles: ["src/engine.mjs"],
        ranVerifyCommand: false,
        hadToolError: true,
        hasPendingSteps: true,
        _editedRawPathsForUiOnly: [editedAbs1],
      },
      aiClosingHook: "要不要重试？",
      turnStatus: "ready",
    });
    assert.equal(rErr.severity, "warn");
    assert.equal(rErr.badge, "有报错");
    assert.equal(rErr.primaryFileLabel, "src/engine.mjs");
    assert.ok(rErr.primaryFileUri.startsWith("file://"));

    // 优先级 2: edited without verify > pending steps > closing question
    const rNoVerify = buildLocalOpenLoopRadar({
      executionSignals: sigGitStatus,
      aiClosingHook: "要不要直接发版？",
      turnStatus: "ready",
    });
    assert.equal(rNoVerify.severity, "warn");
    assert.equal(rNoVerify.badge, "未跑测");
    assert.ok(rNoVerify.summary.includes("2 个文件"));
    assert.equal(rNoVerify.primaryFileLabel, "src/helper.mjs");
    assert.ok(rNoVerify.primaryFileUri.startsWith("file://"));

    // P1-4：turnStatus === "running" 时编辑未跑测不得误报红色/黄色「未跑测」，应退回中性「已改动」
    const rRunningEdited = buildLocalOpenLoopRadar({
      executionSignals: sigGitStatus,
      aiClosingHook: "",
      turnStatus: "running",
    });
    assert.equal(rRunningEdited.severity, "ok");
    assert.equal(rRunningEdited.badge, "已改动");
    assert.ok(rRunningEdited.summary.includes("2 个文件"));

    // P1-3：编辑 7+ 个文件（editedFiles 仅保留前 6，_editedRawPathsForUiOnly 保留末 3）及同名不同目录文件不得错配 label 与 URI
    const sevenFiles = [];
    for (let k = 1; k <= 7; k++) {
      const p = path.join(workDir, "pkg", `file${k}.mjs`);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, `export const v = ${k};\n`, "utf8");
      sevenFiles.push(p);
    }
    const sevenSteps = [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\n批量改 7 个文件\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "修改中",
        tool_calls: sevenFiles.map((p) => ({ name: "edit_file", args: { Path: p } })),
      },
    ];
    const sigSeven = extractLatestTurnExecutionSignals(sevenSteps);
    const radarSeven = buildLocalOpenLoopRadar({
      executionSignals: sigSeven,
      turnStatus: "ready",
    });
    assert.equal(
      radarSeven.primaryFileLabel,
      "pkg/file7.mjs",
      "7+ 个编辑文件时 primaryFileLabel 必须匹配最新 file7.mjs 而非回退到 file1.mjs"
    );
    assert.ok(radarSeven.primaryFileUri.endsWith("/pkg/file7.mjs"));

    const dirBIndex = path.join(workDir, "dirB", "index.mjs");
    const dirAIndex = path.join(workDir, "dirA", "index.mjs");
    fs.mkdirSync(path.dirname(dirBIndex), { recursive: true });
    fs.mkdirSync(path.dirname(dirAIndex), { recursive: true });
    fs.writeFileSync(dirBIndex, "export const b = 1;\n", "utf8");
    fs.writeFileSync(dirAIndex, "export const a = 1;\n", "utf8");
    const sameBaseSig = extractLatestTurnExecutionSignals([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>\n修改两个同名 index.mjs\n</USER_REQUEST>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "修改中",
        tool_calls: [
          { name: "edit_file", args: { Path: dirBIndex } },
          { name: "edit_file", args: { Path: dirAIndex } },
        ],
      },
    ]);
    const sameBaseRadar = buildLocalOpenLoopRadar({
      executionSignals: sameBaseSig,
      turnStatus: "ready",
    });
    assert.equal(
      sameBaseRadar.primaryFileLabel,
      "dirA/index.mjs",
      "同名不同目录文件必须精确匹配目录后缀，不得错配到 dirB/index.mjs"
    );
    assert.ok(sameBaseRadar.primaryFileUri.endsWith("/dirA/index.mjs"));

    // 优先级 3: pending steps > closing question
    const rPending = buildLocalOpenLoopRadar({
      executionSignals: {
        editedFiles: [],
        ranVerifyCommand: false,
        hadToolError: false,
        hasPendingSteps: true,
      },
      aiClosingHook: "要不要继续？",
      turnStatus: "ready",
    });
    assert.equal(rPending.severity, "info");
    assert.equal(rPending.badge, "待闭环");

    // 优先级 4: closing question（仅 ready 时触发）
    const rDecision = buildLocalOpenLoopRadar({
      executionSignals: { editedFiles: [], hadToolError: false, hasPendingSteps: false },
      aiClosingHook: "方案 A 还是 B，你更倾向哪一个？",
      turnStatus: "ready",
    });
    assert.equal(rDecision.severity, "info");
    assert.equal(rDecision.badge, "待拍板");
    assert.equal(
      buildLocalOpenLoopRadar({
        executionSignals: { editedFiles: [], hadToolError: false, hasPendingSteps: false },
        aiClosingHook: "要不要继续？",
        turnStatus: "running",
      }),
      null,
      "running 态不应误报待拍板"
    );

    // 优先级 5: edited + ranVerifyCommand -> ok 已验证
    const rVerifiedDirty = buildLocalOpenLoopRadar({
      executionSignals: {
        editedFiles: ["src/engine.mjs"],
        ranVerifyCommand: true,
        hadToolError: false,
        hasPendingSteps: false,
        _editedRawPathsForUiOnly: [editedAbs1],
      },
      gitState: { branch: "main", dirtyCount: 3, ahead: 1, behind: 0 },
      aiClosingHook: "单测全绿。",
      turnStatus: "ready",
    });
    assert.equal(rVerifiedDirty.severity, "ok");
    assert.equal(rVerifiedDirty.badge, "已验证");
    assert.ok(rVerifiedDirty.summary.includes("3 处未提交"));
    assert.equal(rVerifiedDirty.primaryFileLabel, "src/engine.mjs");

    // 优先级 6: git ahead > 0 && dirtyCount === 0 -> 待推送
    const rAhead = buildLocalOpenLoopRadar({
      executionSignals: { editedFiles: [], ranVerifyCommand: false },
      gitState: { branch: "main", dirtyCount: 0, ahead: 2, behind: 0 },
      aiClosingHook: "已提交本地分支。",
      turnStatus: "ready",
    });
    assert.equal(rAhead.severity, "info");
    assert.equal(rAhead.badge, "待推送");
    assert.ok(rAhead.summary.includes("2 个提交"));

    // 4) mergeOpenLoopRadar：保留 warn 告警与徽章并将 radarNote 放进 detail；无损升级 info / ok / null
    const mergedWarn = mergeOpenLoopRadar(rNoVerify, "**先补单测**\n确认边界条件");
    assert.equal(mergedWarn.severity, "warn");
    assert.equal(mergedWarn.badge, "未跑测");
    assert.equal(mergedWarn.summary, rNoVerify.summary);
    assert.equal(mergedWarn.detail, "先补单测 确认边界条件");
    assert.equal(mergedWarn.source, "hybrid");
    assert.equal(mergedWarn.primaryFileUri, rNoVerify.primaryFileUri);

    const mergedInfo = mergeOpenLoopRadar(rDecision, "确认是否默认开启熔断冷却");
    assert.equal(mergedInfo.severity, "info");
    assert.equal(mergedInfo.badge, "待拍板");
    assert.equal(mergedInfo.summary, "确认是否默认开启熔断冷却");
    assert.equal(mergedInfo.detail, rDecision.summary);
    assert.equal(mergedInfo.source, "hybrid");

    const mergedOk = mergeOpenLoopRadar(rVerifiedDirty, "改动已验证，可核对 diff 提交");
    assert.equal(mergedOk.severity, "ok");
    assert.equal(mergedOk.badge, "已验证");
    assert.equal(mergedOk.summary, "改动已验证，可核对 diff 提交");
    assert.equal(mergedOk.primaryFileLabel, "src/engine.mjs");

    const mergedNull = mergeOpenLoopRadar(null, "还有一处超时配置待确认");
    assert.equal(mergedNull.severity, "info");
    assert.equal(mergedNull.badge, "本轮要点");
    assert.equal(mergedNull.summary, "还有一处超时配置待确认");
    assert.equal(mergedNull.source, "hybrid");

    assert.deepEqual(mergeOpenLoopRadar(rNoVerify, "   "), rNoVerify);
    assert.equal(mergeOpenLoopRadar(null, ""), null);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("4d. v0.7.0 prefs lastDistilledAt、memory 蒸馏统计与样本排序、persona 安全去重原子追加", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-v070-mem-"));
  try {
    // 1) prefs.mjs lastDistilledAt 读写往返
    const prefsPath = path.join(dataDir, "ui_prefs.json");
    assert.equal(loadUiPrefs(prefsPath).lastDistilledAt, "");
    const distillIso = "2026-12-26T12:00:00.000Z";
    const saved = saveUiPrefs(prefsPath, { lastDistilledAt: distillIso });
    assert.equal(saved.lastDistilledAt, distillIso);
    assert.equal(loadUiPrefs(prefsPath).lastDistilledAt, distillIso);

    // 2) memory.mjs computeMemoryStats(newSinceDistill / canDistill / distillSuggested) 与 selectDistillationSamples 排序
    const memPath = path.join(dataDir, "style_memory.jsonl");
    const rankEntries = [
      {
        id: "m_pin",
        ts: "2026-12-26T08:01:00.000Z",
        convId: FIXTURE_IDS.mainReady,
        stepIndex: 1,
        outcome: "exact_hit",
        pinned: true,
        aiHook: "方案 1",
        userReply: "黄金钉选样本：先复现再修。",
        domains: ["engineering"],
      },
      {
        id: "m_edit",
        ts: "2026-12-26T08:02:00.000Z",
        convId: FIXTURE_IDS.mainReady,
        stepIndex: 2,
        outcome: "edited_hit",
        pinned: false,
        aiHook: "方案 2",
        userReply: "改写命中样本：收束到最小改动。",
        domains: ["engineering"],
      },
      {
        id: "m_self",
        ts: "2026-12-26T08:03:00.000Z",
        convId: FIXTURE_IDS.mainReady,
        stepIndex: 3,
        outcome: "self_written",
        pinned: false,
        aiHook: "方案 3",
        userReply: "用户亲写样本：说人话讲重点。",
        domains: ["oss_docs"],
      },
      {
        id: "m_exact",
        ts: "2026-12-26T08:04:00.000Z",
        convId: FIXTURE_IDS.mainReady,
        stepIndex: 4,
        outcome: "exact_hit",
        pinned: false,
        aiHook: "方案 4",
        userReply: "直接采纳样本：确认开工。",
        domains: ["engineering"],
      },
    ];
    fs.writeFileSync(
      memPath,
      `${rankEntries.map((e) => JSON.stringify(e)).join("\n")}\n`,
      "utf8"
    );
    const ranked = selectDistillationSamples(memPath, 10);
    assert.deepEqual(
      ranked.map((e) => e.id),
      ["m_pin", "m_edit", "m_self", "m_exact"],
      "selectDistillationSamples 必须按 pinned > edited_hit > self_written > exact_hit 排序"
    );

    const st4 = computeMemoryStats(memPath);
    assert.equal(st4.total, 4);
    assert.equal(st4.canDistill, false);
    assert.equal(st4.distillSuggested, false);
    assert.equal(st4.newSinceDistill, 4);

    // 补至 8 条 -> canDistill=true, distillSuggested=false
    for (let i = 5; i <= 8; i++) {
      rankEntries.push({
        id: `m_${i}`,
        ts: `2026-12-26T08:0${i}:00.000Z`,
        convId: FIXTURE_IDS.mainReady,
        stepIndex: i,
        outcome: "self_written",
        pinned: false,
        aiHook: `轮次 ${i}`,
        userReply: `第 ${i} 条风格样本，明确边界和验收标准。`,
        domains: ["engineering"],
      });
    }
    fs.writeFileSync(
      memPath,
      `${rankEntries.map((e) => JSON.stringify(e)).join("\n")}\n`,
      "utf8"
    );
    const st8 = computeMemoryStats(memPath);
    assert.equal(st8.total, 8);
    assert.equal(st8.canDistill, true);
    assert.equal(st8.distillSuggested, false);

    // 补至 10 条 -> canDistill=true, distillSuggested=true；传入晚于样本的 lastDistilledAt 后归零
    for (let i = 9; i <= 10; i++) {
      rankEntries.push({
        id: `m_${i}`,
        ts: `2026-12-26T08:${String(i).padStart(2, "0")}:00.000Z`,
        convId: FIXTURE_IDS.mainReady,
        stepIndex: i,
        outcome: "edited_hit",
        pinned: false,
        aiHook: `轮次 ${i}`,
        userReply: `第 ${i} 条改写样本，贴真实输出。`,
        domains: ["engineering"],
      });
    }
    fs.writeFileSync(
      memPath,
      `${rankEntries.map((e) => JSON.stringify(e)).join("\n")}\n`,
      "utf8"
    );
    const st10 = computeMemoryStats(memPath);
    assert.equal(st10.total, 10);
    assert.equal(st10.newSinceDistill, 10);
    assert.equal(st10.canDistill, true);
    assert.equal(st10.distillSuggested, true);

    const stAfterDistill = computeMemoryStats(memPath, 20, {
      lastDistilledAt: "2026-12-26T09:00:00.000Z",
    });
    assert.equal(stAfterDistill.newSinceDistill, 0);
    assert.equal(stAfterDistill.canDistill, true);
    assert.equal(stAfterDistill.distillSuggested, false);

    // 3) persona.mjs appendPersonaRules：原正文逐字节保护、精确/近似去重 (>=0.72)、内联密钥脱敏与缓存失效
    const personaPath = path.join(dataDir, "persona_prompt.md");
    const templatePath = path.join(PROJECT_ROOT, "config", "persona_prompt.md");
    const originalProse = [
      "# 我的私有沟通画像",
      "",
      "保留这段原始说明，一字不改。",
      "- 回答先给结论，不要客套寒暄。",
      "",
    ].join("\n");
    fs.writeFileSync(personaPath, originalProse, "utf8");

    // 先热身 ensurePersonaFile 写入 personaCheckedCache
    ensurePersonaFile(personaPath, templatePath);

    const novelFiltered = filterNovelPersonaRules(
      originalProse,
      [
        "回答先给结论，不要客套寒暄。",
        "回答先给结论不要客套寒暄",
        "所有复杂改造前必须先列最小影响面清单。",
      ],
      0.72
    );
    assert.deepEqual(novelFiltered, ["所有复杂改造前必须先列最小影响面清单。"]);

    const appendRes1 = appendPersonaRules(
      personaPath,
      [
        "回答先给结论，不要客套寒暄。", // 精确重复
        "回答先给结论不要客套寒暄", // >= 0.72 近似重复
        "所有复杂改造前必须先列最小影响面清单。", // 新规则 1
        "所有复杂改造前必须先列最小影响面清单。", // 同批重复
        "不要在日志里泄露 AIzaSyDummySecret12345678901234567890 或 Authorization: Bearer tok_999 密钥。", // 新规则 2 + 内联脱敏
      ],
      templatePath
    );
    assert.equal(appendRes1.addedCount, 2);
    assert.equal(appendRes1.skippedCount, 3);

    const after1 = fs.readFileSync(personaPath, "utf8");
    const originalTrimmed = originalProse.replace(/\s+$/, "");
    const headerPos = after1.indexOf(DISTILL_SECTION_HEADER);
    assert.ok(headerPos > 0);
    assert.equal(
      after1.slice(0, headerPos).replace(/\s+$/, ""),
      originalTrimmed,
      "DISTILL_SECTION_HEADER 之前的既有画像正文必须逐字节保留"
    );
    assert.ok(after1.includes("- 所有复杂改造前必须先列最小影响面清单。"));
    assert.ok(!after1.includes("AIzaSyDummySecret12345678901234567890"));
    assert.ok(!after1.includes("tok_999"));
    assert.ok(after1.includes("[REDACTED_KEY]"));

    // 校验 appendPersonaRules 已失效 personaCheckedCache（下一次 ensurePersonaFile 必须重读文件）
    const resolvedPersona = path.resolve(personaPath);
    let personaReads = 0;
    const origReadFileSync = fs.readFileSync;
    fs.readFileSync = function spyReadPersona(p, ...rest) {
      if (typeof p === "string" && path.resolve(p) === resolvedPersona) {
        personaReads += 1;
      }
      return origReadFileSync.call(this, p, ...rest);
    };
    try {
      ensurePersonaFile(personaPath, templatePath);
      assert.equal(personaReads, 1, "appendPersonaRules 后缓存必须已失效并触发重读");
      ensurePersonaFile(personaPath, templatePath);
      assert.equal(personaReads, 1, "重建缓存后二次调用应命中缓存");
    } finally {
      fs.readFileSync = origReadFileSync;
    }

    // 二次追加应复用同一个 DISTILL_SECTION_HEADER 且不重复生成标题
    const appendRes2 = appendPersonaRules(
      personaPath,
      [
        "所有复杂改造前必须先列最小影响面清单。",
        "代码改动验收必须附带真实终端测试输出。",
      ],
      templatePath
    );
    assert.equal(appendRes2.addedCount, 1);
    assert.equal(appendRes2.skippedCount, 1);
    const after2 = fs.readFileSync(personaPath, "utf8");
    assert.equal(
      after2.split(DISTILL_SECTION_HEADER).length - 1,
      1,
      "DISTILL_SECTION_HEADER 只能出现 1 次"
    );
    assert.ok(after2.includes("- 代码改动验收必须附带真实终端测试输出。"));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("4e. v0.7.0 gemini.mjs 雷达合并与防路径泄露、熔断器跨轮绕过、steerPromptText 五动作与 distillPersonaSuggestions", async () => {
  const brainDir = createFixtureBrainDir();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-v070-gem-"));
  const personaPath = path.join(workDir, "persona_prompt.md");
  const templatePath = path.join(PROJECT_ROOT, "config", "persona_prompt.md");
  fs.writeFileSync(
    personaPath,
    "# 测试画像\n- 回答先给结论，不要客套寒暄。\n",
    "utf8"
  );

  try {
    const editedFile = path.join(workDir, "src", "router.mjs");
    fs.mkdirSync(path.dirname(editedFile), { recursive: true });
    fs.writeFileSync(editedFile, "export const route = () => {};\n", "utf8");

    const radarConvId = "88888888-8888-4888-8888-888888888888";
    const radarConvPath = getTranscriptPath(radarConvId, brainDir);
    fs.mkdirSync(path.dirname(radarConvPath), { recursive: true });
    fs.writeFileSync(
      radarConvPath,
      [
        JSON.stringify({
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          content: "<USER_REQUEST>\n实现模型熔断路由\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "正在编辑 router.mjs",
          tool_calls: [{ name: "edit_file", args: { Path: editedFile } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "已修改 router.mjs，要不要继续？",
        }),
      ].join("\n"),
      "utf8"
    );

    // 1) predictNextSentences：返回合并 radar + 不泄露 primaryFileUri/绝对路径 + healthTracker 跨轮熔断绕过
    let now = 5_000_000;
    const sharedTracker = createModelHealthTracker({ nowFn: () => now });
    const attemptedModelsPerCall = [];
    const seenPredictPrompts = [];

    const makeBreakerTransport = (neonStatus) => {
      const modelsThisCall = [];
      attemptedModelsPerCall.push(modelsThisCall);
      return async (_endpoint, body, usedModel, meta = {}) => {
        modelsThisCall.push(usedModel);
        const promptText =
          typeof body?.input === "string"
            ? body.input
            : body?.contents?.[0]?.parts?.[0]?.text || "";
        seenPredictPrompts.push(promptText);

        if (usedModel === "gemini-4-neon" && neonStatus !== 200) {
          return {
            statusCode: neonStatus,
            body: '{"error":{"code":503,"message":"overloaded"}}',
          };
        }
        const payload = JSON.stringify({
          scene: "verify_or_probe",
          radarNote: "改动 router.mjs 后未跑回归测试",
          candidates: [
            { tag: "先跑单测", text: "跑一遍熔断路由的离线单测并贴结果。" },
            { tag: "查边界", text: "连续失败两次后冷却时间有没有按预期升到 10 分钟？" },
            { tag: "看 diff", text: "贴一下 router.mjs 的改动摘要再决定提交。" },
          ],
        });
        if (meta.api === "interactions") {
          return {
            statusCode: 200,
            body: JSON.stringify({
              steps: [{ type: "model_output", content: [{ type: "text", text: payload }] }],
            }),
          };
        }
        return {
          statusCode: 200,
          body: JSON.stringify({
            candidates: [{ content: { parts: [{ text: payload }] } }],
          }),
        };
      };
    };

    const call1 = await predictNextSentences({
      conversationId: radarConvId,
      brainDir,
      personaPath,
      defaultPersonaPath: templatePath,
      model: "gemini-4-neon",
      forceRefresh: true,
      healthTracker: sharedTracker,
      customTransport: makeBreakerTransport(503),
    });
    assert.equal(call1.circuitBypassed, false);
    assert.equal(call1.fallbackUsed, true);
    assert.equal(call1.model, "gemini-4-hydrogen");
    assert.deepEqual(attemptedModelsPerCall[0], ["gemini-4-neon", "gemini-4-hydrogen"]);
    assert.ok(call1.radar, "predictNextSentences 应返回合并后的 radar");
    assert.equal(call1.radar.severity, "warn");
    assert.equal(call1.radar.badge, "未跑测");
    assert.equal(call1.radar.detail, "改动 router.mjs 后未跑回归测试");
    assert.equal(call1.radar.source, "hybrid");
    assert.equal(call1.radar.primaryFileLabel, "src/router.mjs");
    assert.ok(call1.radar.primaryFileUri.startsWith("file://"));

    for (const p of seenPredictPrompts) {
      assert.ok(!p.includes(call1.radar.primaryFileUri), "Prompt 严禁泄露 primaryFileUri");
      assert.ok(!p.includes(editedFile), "Prompt 严禁泄露本机绝对文件路径");
      assert.ok(!p.includes(workDir), "Prompt 严禁泄露本机临时目录路径");
    }

    // 第 2 轮复用同一 healthTracker（且不传 forceRefresh 验证 P1-2 降级响应不被缓存）：冷却中的 gemini-4-neon 必须被直接绕过且 circuitBypassed=true
    const call2 = await predictNextSentences({
      conversationId: radarConvId,
      brainDir,
      personaPath,
      defaultPersonaPath: templatePath,
      model: "gemini-4-neon",
      forceRefresh: false,
      healthTracker: sharedTracker,
      customTransport: makeBreakerTransport(503),
    });
    assert.equal(call2.fromCache, false, "P1-2: 降级响应不得被写入 predictionCache");
    assert.equal(call2.circuitBypassed, true);
    assert.equal(call2.fallbackUsed, true);
    assert.equal(call2.model, "gemini-4-hydrogen");
    assert.deepEqual(
      attemptedModelsPerCall[1],
      ["gemini-4-hydrogen"],
      "冷却期内不得再对 gemini-4-neon 发起首跳请求"
    );

    // P1-2：手动 clearModelCooldown 后即使 forceRefresh=false 也必须立刻探测主模型恢复，而非返回缓存旧降级结果
    sharedTracker.clearModelCooldown("gemini-4-neon");
    const callRecoveredManual = await predictNextSentences({
      conversationId: radarConvId,
      brainDir,
      personaPath,
      defaultPersonaPath: templatePath,
      model: "gemini-4-neon",
      forceRefresh: false,
      healthTracker: sharedTracker,
      customTransport: makeBreakerTransport(200),
    });
    assert.equal(callRecoveredManual.fromCache, false);
    assert.equal(callRecoveredManual.circuitBypassed, false);
    assert.equal(callRecoveredManual.fallbackUsed, false);
    assert.equal(callRecoveredManual.model, "gemini-4-neon");
    assert.deepEqual(attemptedModelsPerCall[2], ["gemini-4-neon"]);

    // P1-1：同模型协议回退（gemini-4-hydrogen interactions 冷却 -> generateContent 仍是 gemini-4-hydrogen）不得误报 circuitBypassed
    const sameModelTracker = createModelHealthTracker({ nowFn: () => now });
    sameModelTracker.recordFailure("gemini-4-hydrogen", "interactions", {
      statusCode: 503,
    });
    const sameModelApis = [];
    const sameModelRes = await predictNextSentences({
      conversationId: radarConvId,
      brainDir,
      personaPath,
      defaultPersonaPath: templatePath,
      model: "gemini-4-hydrogen",
      forceRefresh: true,
      healthTracker: sameModelTracker,
      customTransport: async (_endpoint, _body, usedModel, meta = {}) => {
        sameModelApis.push(`${usedModel}:${meta.api}`);
        const payload = JSON.stringify({
          scene: "verify_or_probe",
          candidates: [
            { tag: "跑单测", text: "跑一遍熔断路由的离线单测并贴结果。" },
            { tag: "查边界", text: "确认同模型协议切换不误报熔断切换提示。" },
            { tag: "看 diff", text: "贴一下改动摘要再决定提交。" },
          ],
        });
        return {
          statusCode: 200,
          body: JSON.stringify({
            candidates: [{ content: { parts: [{ text: payload }] } }],
          }),
        };
      },
    });
    assert.deepEqual(sameModelApis, ["gemini-4-hydrogen:generateContent"]);
    assert.equal(sameModelRes.fallbackUsed, false);
    assert.equal(
      sameModelRes.circuitBypassed,
      false,
      "P1-1: 同模型 API 协议回退不得误触发 circuitBypassed"
    );

    // 2) steerPromptText：5 个动作走 FAST_TRACK_MODEL 极简 Schema (1024 budget) + 独立空对话模式 + P1-5 fallback budget >= 2048
    const expectedActionIds = ["sharper", "shorter", "add_verify", "bulletize", "pushback"];
    assert.deepEqual(
      STEER_ACTIONS.map((a) => a.id),
      expectedActionIds
    );
    for (const actionId of expectedActionIds) {
      let capturedMeta = null;
      let capturedBody = null;
      const rewrittenText =
        actionId === "bulletize"
          ? "1. 只修路由冷却逻辑。\n2. 补齐离线单测。\n3. 贴通过日志。"
          : `微调输出_${actionId}`;
      const steered = await steerPromptText({
        baseText: "帮我检查一下这段路由逻辑有没有边界问题，顺便补上测试。",
        action: actionId,
        conversationId: radarConvId,
        brainDir,
        personaPath,
        defaultPersonaPath: templatePath,
        customTransport: async (_endpoint, body, usedModel, meta = {}) => {
          capturedBody = body;
          capturedMeta = { usedModel, api: meta.api, thinkingLevel: meta.thinkingLevel };
          return {
            statusCode: 200,
            body: JSON.stringify({
              steps: [
                {
                  type: "model_output",
                  content: [{ type: "text", text: JSON.stringify({ text: rewrittenText }) }],
                },
              ],
            }),
          };
        },
      });
      assert.equal(capturedMeta.usedModel, FAST_TRACK_MODEL);
      assert.equal(capturedMeta.api, "interactions");
      assert.equal(capturedMeta.thinkingLevel, "minimal");
      assert.equal(capturedBody.generation_config.max_output_tokens, 1024);
      assert.deepEqual(capturedBody.response_format.schema.required, ["text"]);
      assert.ok(capturedBody.input.includes("<recent_edited_files>src/router.mjs</recent_edited_files>"));
      assert.ok(!capturedBody.input.includes(editedFile), "微调 Prompt 不得泄露绝对路径");
      assert.equal(steered.action, actionId);
      assert.equal(steered.model, FAST_TRACK_MODEL);
      assert.equal(steered.text, rewrittenText);
    }

    // 独立空对话模式（conversationId=""）
    const standaloneSteer = await steerPromptText({
      baseText: "我觉得这个方案太重了，能不能删繁就简直接做核心功能？",
      action: "shorter",
      conversationId: "",
      personaPath,
      defaultPersonaPath: templatePath,
      customTransport: async () => ({
        statusCode: 200,
        body: JSON.stringify({
          steps: [
            {
              type: "model_output",
              content: [{ type: "text", text: JSON.stringify({ text: "太重了，只做核心功能。" }) }],
            },
          ],
        }),
      }),
    });
    assert.equal(standaloneSteer.text, "太重了，只做核心功能。");
    assert.equal(standaloneSteer.actionLabel, "缩一半");

    // P1-5：steerPromptText 降级至 gemini-3.8-flash (effectiveThinking="low") 时 maxOutputTokens 必须 >= 2048，避免思考耗尽
    let steerFallbackBudget = 0;
    let steerFallbackThinking = "";
    const steerFallbackRes = await steerPromptText({
      baseText: "只修这一处熔断路由逻辑，补齐离线测试。",
      action: "add_verify",
      conversationId: "",
      personaPath,
      defaultPersonaPath: templatePath,
      customTransport: async (_endpoint, body, usedModel, meta = {}) => {
        if (usedModel !== "gemini-3.8-flash") {
          return { statusCode: 503, body: '{"error":{"code":503,"message":"busy"}}' };
        }
        steerFallbackThinking = meta.thinkingLevel;
        steerFallbackBudget = body?.generationConfig?.maxOutputTokens || 0;
        return {
          statusCode: 200,
          body: JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        text: "只修熔断路由逻辑，补离线单测并贴通过日志。",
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
    assert.equal(steerFallbackRes.model, "gemini-3.8-flash");
    assert.equal(steerFallbackThinking, "low");
    assert.ok(
      steerFallbackBudget >= 2048,
      `steerPromptText 降级到 low 思考模型时 maxOutputTokens 必须 >= 2048，实际 ${steerFallbackBudget}`
    );

    await assert.rejects(
      () => steerPromptText({ baseText: "   ", action: "shorter", customTransport: async () => ({}) }),
      /缺少待微调/
    );
    await assert.rejects(
      () => steerPromptText({ baseText: "测试", action: "unknown_op", customTransport: async () => ({}) }),
      /不支持的微调动作/
    );

    // 3) distillPersonaSuggestions：<5 样本友好报错；>=5 样本去重返回新规则
    const smallMemPath = path.join(workDir, "small_mem.jsonl");
    for (let i = 1; i <= 4; i++) {
      recordStyleMemory(smallMemPath, {
        conversationId: radarConvId,
        stepIndex: i,
        outcome: "self_written",
        aiHook: `结束 ${i}`,
        userReply: `测试样本 ${i}，保持简短。`,
      });
    }
    await assert.rejects(
      () =>
        distillPersonaSuggestions({
          personaPath,
          defaultPersonaPath: templatePath,
          memoryPath: smallMemPath,
          customTransport: async () => {
            throw new Error("样本不足时不应发起网络请求");
          },
        }),
      /本地记忆样本不足.*4 条/
    );

    const richMemPath = path.join(workDir, "rich_mem.jsonl");
    for (let i = 1; i <= 6; i++) {
      recordStyleMemory(richMemPath, {
        conversationId: radarConvId,
        stepIndex: i,
        outcome: i % 2 === 0 ? "edited_hit" : "self_written",
        aiHook: `已完成第 ${i} 步，是否继续？`,
        predictedTop1: "好的，请继续下一步。",
        userReply: `样本 #${i}：先贴真实单测输出再推进下一步。`,
        pinned: i === 1,
      });
    }

    let distillPromptSeen = "";
    let distillMaxTokensSeen = 0;
    const distilled = await distillPersonaSuggestions({
      personaPath,
      defaultPersonaPath: templatePath,
      memoryPath: richMemPath,
      model: GEMINI_MODEL,
      thinkingLevel: "medium",
      customTransport: async (_endpoint, body) => {
        distillPromptSeen = body?.input || "";
        distillMaxTokensSeen = body?.generation_config?.max_output_tokens || 0;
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
                      rules: [
                        {
                          title: "重复已有规则",
                          rule: "回答先给结论，不要客套寒暄。",
                          evidence: "已有规则重复项，应被本地去重剔除",
                        },
                        {
                          title: "验收贴真实日志",
                          rule: "每次代码修复完成后，要求附真实命令跑测输出而不是口头汇报。",
                          evidence: "多次将客套句改写为要求贴真实测试输出",
                        },
                        {
                          title: "收束改动范围",
                          rule: "局部修 Bug 时明确限制只改问题模块，禁止顺手重构无关代码。",
                          evidence: "黄金样本与亲写样本高频出现最小范围约束",
                        },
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
    assert.ok(distillPromptSeen.includes("<current_persona>"));
    assert.ok(distillPromptSeen.includes('<memory_samples count="6">'));
    assert.equal(
      distillMaxTokensSeen,
      4096,
      "P1-5: distillPersonaSuggestions(medium) 应遵循 THINKING_BUDGETS(4096) 而非硬编码 2048"
    );
    assert.equal(distilled.sampleCount, 6);
    assert.equal(distilled.rules.length, 2, "重复已有画像的规则必须在本地被去重剔除");
    assert.equal(distilled.rules[0].id, "r_1");
    assert.equal(distilled.rules[0].title, "验收贴真实日志");
    assert.equal(distilled.rules[1].id, "r_2");
    assert.equal(distilled.rules[1].title, "收束改动范围");

    // P2-4：distillPersonaSuggestions 返回全部重复或空数组时优雅返回 rules: []
    const distilledEmpty = await distillPersonaSuggestions({
      personaPath,
      defaultPersonaPath: templatePath,
      memoryPath: richMemPath,
      model: GEMINI_MODEL,
      customTransport: async () => ({
        statusCode: 200,
        body: JSON.stringify({
          steps: [
            {
              type: "model_output",
              content: [{ type: "text", text: JSON.stringify({ rules: [] }) }],
            },
          ],
        }),
      }),
    });
    assert.deepEqual(distilledEmpty.rules, []);
  } finally {
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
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
