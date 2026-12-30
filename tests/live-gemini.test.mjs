import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  DEFAULT_BRAIN_DIR,
  FAST_TRACK_MODEL,
  GEMINI_MODEL,
  resolveGeminiApiKey,
} from "../src/core.mjs";

test("live: v0.6.0 已安装插件真实读取本地 brain 并对比 track=fast (Flash-Lite 3.5) 与 track=deep (强推理模型) 耗时与候选质量", async (t) => {
  const apiKey = resolveGeminiApiKey();
  if (!apiKey) {
    t.skip("未检测到 GEMINI_API_KEY，跳过线上联调测试");
    return;
  }
  if (!fs.existsSync(DEFAULT_BRAIN_DIR)) {
    t.skip("未检测到本地 Antigravity brain 目录，跳过线上联调测试");
    return;
  }

  const pluginDir = path.join(
    os.homedir(),
    ".gemini",
    "config",
    "plugins",
    "next-prompt-predictor"
  );
  const installedServer = path.join(pluginDir, "bin", "server.cjs");
  const installedHtml = path.join(pluginDir, "dist", "app.html");
  const defaultPersona = path.join(pluginDir, "config", "persona_prompt.md");
  const userPersona = path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "plugin_data",
    "next-prompt-predictor",
    "persona_prompt.md"
  );

  assert.ok(fs.existsSync(installedServer), "请先运行 npm run install:plugin");

  const client = new Client(
    { name: "npp-live-smoke", version: "0.6.0" },
    { capabilities: {} }
  );
  const transport = new StdioClientTransport({
    command: "node",
    args: [
      installedServer,
      `--app-html=${installedHtml}`,
      `--persona=${userPersona}`,
      `--default-persona=${defaultPersona}`,
    ],
  });

  await client.connect(transport);
  try {
    const openRes = await client.callTool({ name: "open_panel", arguments: {} });
    assert.equal(Boolean(openRes.isError), false);
    const convs = openRes.structuredContent?.conversations || [];
    assert.ok(convs.length > 0, "应读取到至少 1 条真实顶层主对话");

    const targetConv =
      convs.find((c) => c.turnStatus === "ready") ||
      convs.find((c) => typeof c.lastCompletedPlannerStepIndex === "number") ||
      convs[0];

    // 1) Fast track (Flash-Lite 3.5 + minimal thinking)
    const fastStart = Date.now();
    const fastRes = await client.callTool({
      name: "app_predict_next",
      arguments: {
        conversationId: targetConv.id,
        track: "fast",
        forceRefresh: true,
      },
    });
    const fastWallMs = Date.now() - fastStart;
    assert.equal(
      Boolean(fastRes.isError),
      false,
      `线上 fast 轨预测报错: ${JSON.stringify(fastRes.structuredContent)}`
    );
    const fastPred = fastRes.structuredContent;
    assert.equal(fastPred.track, "fast");
    assert.equal(fastPred.requestedModel, FAST_TRACK_MODEL);
    assert.ok(fastPred.candidates.length >= 3 && fastPred.candidates.length <= 4);
    assert.ok(!JSON.stringify(fastRes).includes(apiKey), "fast 轨严禁泄漏 API Key");

    // 2) Deep track (用户配置的强推理模型，默认 Gemini 4 Hydrogen)
    const deepStart = Date.now();
    const deepRes = await client.callTool({
      name: "app_predict_next",
      arguments: {
        conversationId: targetConv.id,
        track: "deep",
        forceRefresh: true,
      },
    });
    const deepWallMs = Date.now() - deepStart;
    assert.equal(
      Boolean(deepRes.isError),
      false,
      `线上 deep 轨预测报错: ${JSON.stringify(deepRes.structuredContent)}`
    );
    const deepPred = deepRes.structuredContent;
    assert.equal(deepPred.track, "deep");
    assert.ok(typeof deepPred.model === "string" && deepPred.model.length > 0);
    assert.ok(deepPred.candidates.length >= 3 && deepPred.candidates.length <= 4);
    assert.ok(!JSON.stringify(deepRes).includes(apiKey), "deep 轨严禁泄漏 API Key");

    // 3) 验证同轨缓存命中
    const cachedRes = await client.callTool({
      name: "app_predict_next",
      arguments: {
        conversationId: targetConv.id,
        track: "deep",
        forceRefresh: false,
      },
    });
    assert.equal(cachedRes.structuredContent?.fromCache, true);

    const fastMs = typeof fastPred.durationMs === "number" ? fastPred.durationMs : fastWallMs;
    const deepMs = typeof deepPred.durationMs === "number" ? deepPred.durationMs : deepWallMs;
    const domainTag = Array.isArray(deepPred.domainLabels) && deepPred.domainLabels.length
      ? deepPred.domainLabels.join("+")
      : "通用";
    const gitTag = deepPred.gitState?.branch
      ? `git=${deepPred.gitState.branch}(${deepPred.gitState.dirtyCount || 0}改)`
      : "git=无";

    console.log(
      `[live v0.6.0] 实测通过: "${targetConv.title}" (step #${deepPred.basedOnStepIndex}, ${deepPred.turnCountUsed} 轮, 领域=${domainTag}, ${gitTag}, defaultModel=${GEMINI_MODEL})`
    );
    console.log(
      `[live v0.6.0] 延迟对比: fast=${fastMs}ms (wall ${fastWallMs}ms, used=${fastPred.model}, api=${fastPred.apiUsed}, thinking=${fastPred.effectiveThinkingLevel || fastPred.thinkingLevel}) vs deep=${deepMs}ms (wall ${deepWallMs}ms, requested=${deepPred.requestedModel || deepPred.model}, used=${deepPred.model}, api=${deepPred.apiUsed}, thinking=${deepPred.effectiveThinkingLevel || deepPred.thinkingLevel}, fallback=${Boolean(deepPred.fallbackUsed)}${deepPred.fallbackReason ? `:${deepPred.fallbackReason}` : ""})`
    );
    console.log("  --- track=fast (Flash-Lite 3.5) ---");
    for (const c of fastPred.candidates) {
      console.log(`  - [${c.label}] (${c.text.length}字) ${c.text}`);
    }
    console.log("  --- track=deep (强推理模型) ---");
    for (const c of deepPred.candidates) {
      console.log(`  - [${c.label}] (${c.text.length}字) ${c.text}`);
    }
  } finally {
    await client.close();
  }
});
