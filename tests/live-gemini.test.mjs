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
  steerPromptText,
} from "../src/core.mjs";

test("live: v0.7.0 已安装插件真实读取本地 brain，验证 fast/deep 双轨与 steerPromptText 极速微调（不改动真实画像）", async (t) => {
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
    { name: "npp-live-smoke", version: "0.7.0" },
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

    // 3) 验证同轨缓存命中与 v0.7.0 降级不缓存 + 熔断绕行
    let deepSecondSummary = "";
    if (!fastPred.fallbackUsed && !fastPred.circuitBypassed) {
      const fastCachedRes = await client.callTool({
        name: "app_predict_next",
        arguments: {
          conversationId: targetConv.id,
          track: "fast",
          forceRefresh: false,
        },
      });
      assert.equal(fastCachedRes.structuredContent?.fromCache, true);
    }

    const deepSecondStart = Date.now();
    const deepSecondRes = await client.callTool({
      name: "app_predict_next",
      arguments: {
        conversationId: targetConv.id,
        track: "deep",
        forceRefresh: false,
      },
    });
    const deepSecondWallMs = Date.now() - deepSecondStart;
    assert.equal(
      Boolean(deepSecondRes.isError),
      false,
      `线上 deep 二次校验报错: ${JSON.stringify(deepSecondRes.structuredContent)}`
    );
    const deepSecondPred = deepSecondRes.structuredContent;
    if (!deepPred.fallbackUsed && !deepPred.circuitBypassed) {
      assert.equal(deepSecondPred?.fromCache, true);
      deepSecondSummary = `deepCacheHit=true (${deepSecondWallMs}ms)`;
    } else {
      assert.equal(
        deepSecondPred?.fromCache,
        false,
        "v0.7.0 降级/熔断响应不应写入 predictionCache"
      );
      if (
        deepPred.requestedModel &&
        deepPred.model &&
        deepPred.model !== deepPred.requestedModel
      ) {
        assert.equal(
          deepSecondPred?.circuitBypassed,
          true,
          "原模型首次失败降级后，紧接二跳应直接熔断绕行健康模型"
        );
      }
      const deepSecondMs =
        typeof deepSecondPred?.durationMs === "number"
          ? deepSecondPred.durationMs
          : deepSecondWallMs;
      deepSecondSummary = `deepCircuitBypassed=${Boolean(deepSecondPred?.circuitBypassed)} (used=${deepSecondPred?.model}, ${deepSecondMs}ms vs 首次 ${deepWallMs}ms)`;
    }

    // 4) 轻量实测 steerPromptText（shorter）：绝不修改真实 persona_prompt.md
    const steerSample =
      "我觉得这个改动目前看起来范围有点偏大了，请先不要急着重构其他无关文件，只修复当前报错的那一个模块，修完跑一遍离线单测把真实通过日志贴给我看。";
    const toolsRes = await client.listTools();
    const hasSteerTool = toolsRes.tools.some((tool) => tool.name === "app_steer_prompt");
    const steerStart = Date.now();
    let steerOut;
    if (hasSteerTool) {
      const steerRes = await client.callTool({
        name: "app_steer_prompt",
        arguments: {
          baseText: steerSample,
          action: "shorter",
          conversationId: targetConv.id,
        },
      });
      assert.equal(
        Boolean(steerRes.isError),
        false,
        `线上 app_steer_prompt 报错: ${JSON.stringify(steerRes.structuredContent)}`
      );
      steerOut = steerRes.structuredContent;
    } else {
      steerOut = await steerPromptText({
        baseText: steerSample,
        action: "shorter",
        conversationId: targetConv.id,
        personaPath: userPersona,
        defaultPersonaPath: defaultPersona,
      });
    }
    const steerWallMs = Date.now() - steerStart;
    assert.equal(steerOut.action, "shorter");
    assert.ok(
      typeof steerOut.text === "string" && steerOut.text.trim().length > 0,
      "steerPromptText 必须返回非空文本"
    );
    assert.ok(
      steerWallMs < 15_000,
      `steerPromptText 延迟异常偏高: ${steerWallMs}ms`
    );
    assert.ok(!JSON.stringify(steerOut).includes(apiKey), "steer 轨严禁泄漏 API Key");

    const fastMs = typeof fastPred.durationMs === "number" ? fastPred.durationMs : fastWallMs;
    const deepMs = typeof deepPred.durationMs === "number" ? deepPred.durationMs : deepWallMs;
    const steerMs = typeof steerOut.durationMs === "number" ? steerOut.durationMs : steerWallMs;
    const domainTag = Array.isArray(deepPred.domainLabels) && deepPred.domainLabels.length
      ? deepPred.domainLabels.join("+")
      : "通用";
    const gitTag = deepPred.gitState?.branch
      ? `git=${deepPred.gitState.branch}(${deepPred.gitState.dirtyCount || 0}改)`
      : "git=无";

    console.log(
      `[live v0.7.0] 实测通过: "${targetConv.title}" (step #${deepPred.basedOnStepIndex}, ${deepPred.turnCountUsed} 轮, 领域=${domainTag}, ${gitTag}, defaultModel=${GEMINI_MODEL})`
    );
    console.log(
      `[live v0.7.0] 延迟对比: fast=${fastMs}ms (wall ${fastWallMs}ms, used=${fastPred.model}, api=${fastPred.apiUsed}, thinking=${fastPred.effectiveThinkingLevel || fastPred.thinkingLevel}) vs deep=${deepMs}ms (wall ${deepWallMs}ms, requested=${deepPred.requestedModel || deepPred.model}, used=${deepPred.model}, api=${deepPred.apiUsed}, thinking=${deepPred.effectiveThinkingLevel || deepPred.thinkingLevel}, circuitBypassed=${Boolean(deepPred.circuitBypassed)}, fallback=${Boolean(deepPred.fallbackUsed)}${deepPred.fallbackReason ? `:${deepPred.fallbackReason}` : ""}) | ${deepSecondSummary}`
    );
    console.log(
      `[live v0.7.0] 微调实测 (shorter, via=${hasSteerTool ? "mcp:app_steer_prompt" : "core:steerPromptText"}): ${steerMs}ms (wall ${steerWallMs}ms, used=${steerOut.model}, ${steerSample.length}字 -> ${steerOut.text.length}字) => ${steerOut.text}`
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
