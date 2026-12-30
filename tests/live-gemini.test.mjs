import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  DEFAULT_BRAIN_DIR,
  GEMINI_MODEL,
  resolveGeminiApiKey,
} from "../src/core.mjs";

test("live: 已安装插件真实读取本地 brain 并调用 Gemini 4 Hydrogen (Interactions API) 生成 3~4 条候选句", async (t) => {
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
    { name: "npp-live-smoke", version: "0.5.0" },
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

    const predRes = await client.callTool({
      name: "app_predict_next",
      arguments: { conversationId: targetConv.id, forceRefresh: false },
    });
    assert.equal(
      Boolean(predRes.isError),
      false,
      `线上预测报错: ${JSON.stringify(predRes.structuredContent)}`
    );

    const pred = predRes.structuredContent;
    assert.ok(typeof pred.model === "string" && pred.model.length > 0);
    assert.ok(pred.candidates.length >= 3 && pred.candidates.length <= 4);
    assert.ok(!JSON.stringify(predRes).includes(apiKey), "严禁泄漏 API Key");

    const cachedRes = await client.callTool({
      name: "app_predict_next",
      arguments: { conversationId: targetConv.id, forceRefresh: false },
    });
    assert.equal(cachedRes.structuredContent?.fromCache, true);

    console.log(
      `[live] 实测通过: "${targetConv.title}" (step #${pred.basedOnStepIndex}, ${pred.turnCountUsed} 轮, api=${pred.apiUsed || "generateContent"}, thinking=${pred.thinkingLevel || "medium"}, requested=${pred.requestedModel || pred.model}, used=${pred.model}, fallback=${Boolean(pred.fallbackUsed)}${pred.fallbackReason ? `:${pred.fallbackReason}` : ""})`
    );
    for (const c of pred.candidates) {
      console.log(`  - [${c.label}] (${c.text.length}字) ${c.text}`);
    }
  } finally {
    await client.close();
  }
});
