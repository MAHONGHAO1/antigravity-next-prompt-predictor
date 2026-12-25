import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  GEMINI_MODEL,
  PROJECT_ROOT,
  buildDialogueContextBlock,
  ensurePersonaFile,
  extractRecentDialogueTurns,
  getTranscriptPath,
  inspectTranscriptSummary,
  listTopLevelConversations,
  predictNextSentences,
  redactSecrets,
  resolveOutboundProxyUrl,
} from "../src/core.mjs";
import { FIXTURE_IDS, createFixtureBrainDir } from "./helpers.mjs";

test("1. 隐私裁剪、大文件逆向尾读、半轮未回复提示、密钥/代理凭证脱敏与 NO_PROXY", () => {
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

test("3. 画像文件首次引导与升级防覆盖 + 确定性预测归一化与缓存验证", async () => {
  const brainDir = createFixtureBrainDir();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-data-"));
  const userPersonaPath = path.join(dataDir, "persona_prompt.md");
  const templatePath = path.join(PROJECT_ROOT, "config", "persona_prompt.md");

  try {
    assert.equal(fs.existsSync(userPersonaPath), false);
    const bootstrapped = ensurePersonaFile(userPersonaPath, templatePath);
    assert.equal(bootstrapped, userPersonaPath);
    assert.equal(fs.existsSync(userPersonaPath), true);

    // 模拟用户自定义修改后，再次 ensurePersonaFile 不得覆盖
    fs.writeFileSync(userPersonaPath, "# MY CUSTOM PERSONA\n保持简短。", "utf8");
    ensurePersonaFile(userPersonaPath, templatePath);
    assert.ok(fs.readFileSync(userPersonaPath, "utf8").includes("MY CUSTOM PERSONA"));

    let callCount = 0;
    const mockTransport = async () => {
      callCount += 1;
      return {
        statusCode: 200,
        body: JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      candidates: [
                        { kind: "confirm_advance", text: "1. **按这个最小方案直接改，跑完贴输出。**" },
                        { kind: "challenge_evidence", text: "你刚实测了吗？把报错贴出来核一下。" },
                        { kind: "correct_scope", text: "别动无关文件，只改这处。" },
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
      customTransport: mockTransport,
    });
    assert.equal(first.model, GEMINI_MODEL);
    assert.equal(first.fromCache, false);
    assert.equal(first.candidates[0].text, "按这个最小方案直接改，跑完贴输出。");
    assert.equal(callCount, 1);

    const second = await predictNextSentences({
      conversationId: FIXTURE_IDS.mainReady,
      brainDir,
      personaPath: userPersonaPath,
      defaultPersonaPath: templatePath,
      customTransport: mockTransport,
    });
    assert.equal(second.fromCache, true);
    assert.equal(callCount, 1, "同一 anchorStep 未强制刷新应命中内存缓存");
  } finally {
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("4. 打包后 dist/server.cjs MCP stdio 握手、工具名 <=64 字符、APP_ONLY 无 resourceUri 与 CSP 自检", async () => {
  const brainDir = createFixtureBrainDir();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-mcp-data-"));
  const distServer = path.join(PROJECT_ROOT, "dist", "server.cjs");
  const distHtml = path.join(PROJECT_ROOT, "dist", "app.html");
  const defaultPersona = path.join(PROJECT_ROOT, "config", "persona_prompt.md");

  assert.ok(fs.existsSync(distServer), "dist/server.cjs 应已构建");
  assert.ok(fs.existsSync(distHtml), "dist/app.html 应已构建");

  const client = new Client(
    { name: "npp-offline-smoke", version: "0.2.0" },
    { capabilities: {} }
  );
  const transport = new StdioClientTransport({
    command: "node",
    args: [
      distServer,
      `--app-html=${distHtml}`,
      `--persona=${path.join(dataDir, "persona_prompt.md")}`,
      `--default-persona=${defaultPersona}`,
      `--brain-dir=${brainDir}`,
    ],
    env: {
      ...process.env,
      ANTIGRAVITY_LS_ADDRESS: "",
      ANTIGRAVITY_CSRF_TOKEN: "",
      PREDICTOR_PERSONA_PATH: "",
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

    const pollTool = toolsRes.tools.find((t) => t.name === "app_poll_state");
    const predictTool = toolsRes.tools.find((t) => t.name === "app_predict_next");
    assert.deepEqual(pollTool?._meta?.ui?.visibility, ["app"]);
    assert.deepEqual(predictTool?._meta?.ui?.visibility, ["app"]);
    assert.equal(pollTool?._meta?.ui?.resourceUri, undefined);
    assert.equal(predictTool?._meta?.ui?.resourceUri, undefined);

    const resRead = await client.readResource({
      uri: "ui://next-prompt-predictor/app.html",
    });
    const htmlContent = resRead.contents?.[0]?.text || "";
    assert.equal(resRead.contents?.[0]?.mimeType, "text/html;profile=mcp-app");
    assert.ok(htmlContent.includes("<script>"));
    assert.ok(!/<script[^>]+src=/i.test(htmlContent));
    assert.ok(!/<link[^>]+rel=["']stylesheet["']/i.test(htmlContent));

    const openRes = await client.callTool({ name: "open_panel", arguments: {} });
    assert.equal(Boolean(openRes.isError), false);
    assert.equal(openRes.structuredContent?.activeConversationId, FIXTURE_IDS.mainReady);
    assert.equal(
      fs.existsSync(path.join(dataDir, "persona_prompt.md")),
      true,
      "首次调用 open_panel 后应自动引导生成持久化画像文件"
    );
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
