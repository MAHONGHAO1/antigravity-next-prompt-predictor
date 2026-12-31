import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_LENGTH_MODE,
  DEFAULT_QUICK_PHRASES,
  DEFAULT_TEMPLATE_PERSONA_PATH,
  DEFAULT_THINKING_LEVEL,
  FAST_TRACK_MODEL,
  GEMINI_MODEL,
  LENGTH_MODE_OPTIONS,
  MODEL_OPTIONS,
  PROJECT_ROOT,
  THINKING_LEVEL_OPTIONS,
  getTranscriptPath,
  inspectTranscriptSummary,
  listTopLevelConversations,
} from "../src/core.mjs";
import {
  FIXTURE_IDS,
  createFixtureBrainDir,
  resolveBrowserExecutable,
} from "./helpers.mjs";

const STRICT_CSP_META =
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:;">`;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, { agent: false }, (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on("error", reject);
  });
}

async function buildFixturePollState(
  brainDir,
  { selectedConversationId = "", followLatest = true } = {}
) {
  const listing = await listTopLevelConversations({
    brainDir,
    lsAddress: "",
    csrfToken: "",
    limit: 25,
  });
  const conversations = listing.conversations;

  let activeConv = null;
  if (!followLatest && selectedConversationId) {
    activeConv =
      conversations.find((c) => c.id === selectedConversationId) || null;
    if (!activeConv) {
      const tPath = getTranscriptPath(selectedConversationId, brainDir);
      const summary = tPath ? inspectTranscriptSummary(tPath) : null;
      if (summary) {
        activeConv = {
          id: selectedConversationId,
          title: summary.fallbackTitle,
          runState: summary.turnStatus === "ready" ? "RUN_STATE_IDLE" : "RUN_STATE_RUNNING",
          latestStepIndex: summary.latestStepIndex,
          latestReadyPlannerStepIndex: summary.latestReadyPlannerStepIndex,
          lastCompletedPlannerStepIndex: summary.lastCompletedPlannerStepIndex,
          turnStatus: summary.turnStatus,
          updatedAtMs: summary.lastDialogueAtMs || summary.lastActivityAtMs || summary.mtimeMs,
          source: "manual_selected",
        };
      }
    }
  }
  if (!activeConv && conversations.length > 0) {
    activeConv = conversations[0];
  }

  return {
    conversations,
    discoverySource: listing.discoverySource,
    lsStatus: listing.lsStatus,
    hostConversationId: null,
    activeConversationId: activeConv?.id || null,
    activeTitle: activeConv?.title || "暂无活跃主对话",
    latestStepIndex: activeConv?.latestStepIndex ?? null,
    latestReadyPlannerStepIndex: activeConv?.latestReadyPlannerStepIndex ?? null,
    lastCompletedPlannerStepIndex: activeConv?.lastCompletedPlannerStepIndex ?? null,
    turnStatus: activeConv?.turnStatus || "empty",
    hasApiKey: true,
    model: GEMINI_MODEL,
    modelOptions: MODEL_OPTIONS,
    thinkingLevel: DEFAULT_THINKING_LEVEL,
    thinkingLevelOptions: THINKING_LEVEL_OPTIONS,
    lengthMode: DEFAULT_LENGTH_MODE,
    lengthModeOptions: LENGTH_MODE_OPTIONS,
    dualTrack: true,
    fastTrackModel: FAST_TRACK_MODEL,
    memoryStats: {
      total: 0,
      pinnedCount: 0,
      recentCount: 0,
      exactHits: 0,
      editedHits: 0,
      hitRatePct: 0,
    },
    prefs: {
      model: GEMINI_MODEL,
      thinkingLevel: DEFAULT_THINKING_LEVEL,
      lengthMode: DEFAULT_LENGTH_MODE,
      dualTrack: true,
      quickPhrases: DEFAULT_QUICK_PHRASES.map((p) => ({ ...p })),
    },
    personaPath: DEFAULT_TEMPLATE_PERSONA_PATH,
    personaFileUri: pathToFileURL(DEFAULT_TEMPLATE_PERSONA_PATH).href,
    checkedAt: new Date().toISOString(),
  };
}

function createHostPageHtml(appHtmlWithCsp, initialToolResult) {
  const safeAppHtmlLiteral = JSON.stringify(appHtmlWithCsp).replace(
    /<\/script/gi,
    () => "<\\/script"
  );
  const safeInitResultLiteral = JSON.stringify(initialToolResult).replace(
    /<\/script/gi,
    () => "<\\/script"
  );
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>MCP Host E2E Harness</title>
</head>
<body>
  <iframe id="mcp-frame" sandbox="allow-scripts" style="width:380px;height:680px;border:0;"></iframe>
  <script>
    const APP_HTML = ${safeAppHtmlLiteral};
    const INIT_TOOL_RESULT = ${safeInitResultLiteral};
    const frame = document.getElementById("mcp-frame");
    window.__e2e = {
      initialized: false,
      toolCalls: [],
      sentMessages: [],
      errors: [],
    };

    window.addEventListener("message", async (event) => {
      if (event.source !== frame.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;

      const reply = (payload) => {
        frame.contentWindow.postMessage(payload, "*");
      };

      if (msg.method === "ui/initialize") {
        reply({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "e2e-antigravity-host", version: "1.0.0" },
            hostCapabilities: {
              message: { text: {} },
              serverTools: {},
            },
            hostContext: {
              theme: "dark",
              platform: "web",
              displayMode: "inline",
            },
          },
        });
        return;
      }

      if (msg.method === "ui/notifications/initialized") {
        window.__e2e.initialized = true;
        reply({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: {
            content: [{ type: "text", text: "init" }],
            structuredContent: INIT_TOOL_RESULT,
          },
        });
        return;
      }

      if (msg.method === "tools/call") {
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        window.__e2e.toolCalls.push({ name, args });
        try {
          const res = await fetch("/mcp-tool", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, args }),
          });
          const data = await res.json();
          reply({ jsonrpc: "2.0", id: msg.id, result: data });
        } catch (err) {
          window.__e2e.errors.push(String(err));
          reply({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              isError: true,
              content: [{ type: "text", text: String(err) }],
            },
          });
        }
        return;
      }

      if (msg.method === "ui/message") {
        window.__e2e.sentMessages.push(msg.params);
        reply({ jsonrpc: "2.0", id: msg.id, result: { isError: false } });
      }
    });

    frame.srcdoc = APP_HTML;
  </script>
</body>
</html>`;
}

function createCdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  const ready = new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (err) => reject(err), { once: true });
  });

  ws.addEventListener("message", (event) => {
    const data = JSON.parse(String(event.data));
    if (typeof data.id === "number" && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) {
        reject(new Error(data.error.message || JSON.stringify(data.error)));
      } else {
        resolve(data.result);
      }
      return;
    }
    if (data.method && listeners.has(data.method)) {
      for (const fn of listeners.get(data.method)) {
        fn(data.params);
      }
    }
  });

  return {
    ready,
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    send(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

test("6. 跨平台沙箱 iframe E2E（离线夹具）：严格 CSP 握手、双轨静默升级与交互锁、记忆抽屉、轮询/Tab 零重建、Ctrl+Enter 直发与防串台改绑", async (t) => {
  const browserPath = resolveBrowserExecutable();
  if (!browserPath) {
    t.skip("未检测到 Chrome/Edge/Chromium，跳过浏览器 E2E");
    return;
  }

  const distHtmlPath = path.join(PROJECT_ROOT, "dist", "app.html");
  assert.ok(fs.existsSync(distHtmlPath), "请先运行 npm run build 生成 dist/app.html");

  const rawAppHtml = fs.readFileSync(distHtmlPath, "utf8");
  const appHtmlWithCsp = rawAppHtml.replace(
    /<head>/i,
    () => `<head>\n  ${STRICT_CSP_META}`
  );

  const brainDir = createFixtureBrainDir();
  const mockPrefs = {
    model: GEMINI_MODEL,
    thinkingLevel: DEFAULT_THINKING_LEVEL,
    lengthMode: DEFAULT_LENGTH_MODE,
    dualTrack: true,
    quickPhrases: DEFAULT_QUICK_PHRASES.map((p) => ({ ...p })),
  };
  let mockMemories = [
    {
      id: "mem_seed_1",
      ts: "2026-12-25T08:01:00.000Z",
      outcome: "exact_hit",
      pinned: false,
      domains: ["engineering"],
      scene: "verify_or_probe",
      aiHook: "改动已完成，要不要提交？",
      userReply: "先贴一下改动清单和单测日志再提交。",
    },
    {
      id: "mem_seed_2",
      ts: "2026-12-25T08:02:00.000Z",
      outcome: "self_written",
      pinned: false,
      domains: ["oss_docs"],
      scene: "trim_or_redirect",
      aiHook: "文案已更新，请审阅。",
      userReply: "AI味太重，说人话重写首屏。",
    },
  ];
  let mockMemSeq = 3;

  const getMockMemoryStats = () => {
    const pinnedCount = mockMemories.filter((m) => m.pinned).length;
    const exactHits = mockMemories.filter((m) => m.outcome === "exact_hit").length;
    const editedHits = mockMemories.filter((m) => m.outcome === "edited_hit").length;
    const total = mockMemories.length;
    return {
      total,
      pinnedCount,
      recentCount: total,
      exactHits,
      editedHits,
      hitRatePct:
        total > 0 ? Math.round(((exactHits + editedHits) / total) * 100) : 0,
    };
  };

  const getOrderedMockMemories = () => {
    const pinned = mockMemories.filter((m) => m.pinned).reverse();
    const regular = mockMemories.filter((m) => !m.pinned).reverse();
    return [...pinned, ...regular];
  };

  const FAST_34_TOP1 = "极速初稿34：按最小方案先改并跑测试。";
  const DEEP_34_TOP1 = "按这个最小方案改，跑完贴输出。";
  const FAST_36_TOP1 = "极速初稿36：直接跑回归测试并贴日志。";
  const DEEP_36_TOP1 = "深度版36：按最小改动补齐边界单测，贴出完整通过日志再提交。";
  const FAST_38_TOP1 = "极速初稿38：待主对话切入运行态后应取消慢轨。";
  const DEEP_38_STALE_TOP1 = "STALE_DEEP_38_MUST_NOT_OVERWRITE_OR_BANNER";
  const FAST_40_TOP1 = "极速初稿40：锁卡弹横幅后应随运行态立即收起。";
  const DEEP_40_STALE_TOP1 = "STALE_DEEP_40_BANNER_MUST_DISMISS";

  let forcedRunningForMainReady = false;
  let extraDeepDelayMs = 0;
  const deepCompletedSteps = [];

  const initState = await buildFixturePollState(brainDir);
  initState.memoryStats = getMockMemoryStats();
  assert.equal(initState.activeConversationId, FIXTURE_IDS.mainReady);

  const hostPageHtml = createHostPageHtml(appHtmlWithCsp, {
    kind: "init_state",
    requestedConversationId: null,
    ...initState,
  });

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(hostPageHtml);
      return;
    }

    if (req.method === "POST" && req.url === "/mcp-tool") {
      const chunks = [];
      req.on("data", (d) => chunks.push(d));
      req.on("end", async () => {
        try {
          const { name, args } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          let result;
          if (name === "app_poll_state") {
            const state = await buildFixturePollState(brainDir, {
              selectedConversationId: args?.selectedConversationId || "",
              followLatest: args?.followLatest !== false,
            });
            if (forcedRunningForMainReady) {
              state.conversations = state.conversations.map((c) =>
                c.id === FIXTURE_IDS.mainReady
                  ? {
                      ...c,
                      turnStatus: "running",
                      runState: "RUN_STATE_RUNNING",
                      latestReadyPlannerStepIndex: null,
                      latestStepIndex: Math.max((c.latestStepIndex ?? 38) + 1, 39),
                    }
                  : c
              );
              if (state.activeConversationId === FIXTURE_IDS.mainReady) {
                const patched = state.conversations.find(
                  (c) => c.id === FIXTURE_IDS.mainReady
                );
                state.turnStatus = "running";
                state.latestReadyPlannerStepIndex = null;
                state.latestStepIndex = patched?.latestStepIndex ?? 39;
              }
            }
            state.model = mockPrefs.model;
            state.thinkingLevel = mockPrefs.thinkingLevel;
            state.lengthMode = mockPrefs.lengthMode;
            state.dualTrack = mockPrefs.dualTrack;
            state.memoryStats = getMockMemoryStats();
            state.prefs = { ...mockPrefs };
            result = {
              content: [{ type: "text", text: "ok" }],
              structuredContent: { kind: "poll_state", ...state },
            };
          } else if (name === "app_save_prefs") {
            if (typeof args?.model === "string" && args.model.trim()) {
              mockPrefs.model = args.model.trim();
            }
            if (typeof args?.thinkingLevel === "string" && args.thinkingLevel.trim()) {
              mockPrefs.thinkingLevel = args.thinkingLevel.trim();
            }
            if (typeof args?.lengthMode === "string" && args.lengthMode.trim()) {
              mockPrefs.lengthMode = args.lengthMode.trim();
            }
            if (typeof args?.dualTrack === "boolean") {
              mockPrefs.dualTrack = args.dualTrack;
            }
            if (Array.isArray(args?.quickPhrases) && args.quickPhrases.length > 0) {
              mockPrefs.quickPhrases = args.quickPhrases;
            }
            result = {
              content: [{ type: "text", text: "saved" }],
              structuredContent: { kind: "prefs_saved", prefs: { ...mockPrefs } },
            };
          } else if (name === "app_record_feedback") {
            mockMemories.push({
              id: `mem_fb_${mockMemSeq++}`,
              ts: new Date().toISOString(),
              outcome: args?.outcome || "self_written",
              pinned: false,
              domains: Array.isArray(args?.domains) ? args.domains : [],
              scene: args?.scene || "",
              aiHook: args?.aiHook || "",
              userReply: args?.userReply || "",
            });
            result = {
              content: [{ type: "text", text: "recorded" }],
              structuredContent: {
                kind: "feedback_recorded",
                recorded: true,
                memoryStats: getMockMemoryStats(),
              },
            };
          } else if (name === "app_manage_memory") {
            const action = String(args?.action || "list");
            const targetId = String(args?.id || "");
            let ok = true;
            if (action === "pin") {
              const target = mockMemories.find((m) => m.id === targetId);
              if (target) {
                target.pinned = !target.pinned;
              } else {
                ok = false;
              }
            } else if (action === "delete") {
              const prevLen = mockMemories.length;
              mockMemories = mockMemories.filter((m) => m.id !== targetId);
              ok = mockMemories.length < prevLen;
            }
            result = {
              content: [{ type: "text", text: ok ? "ok" : "noop" }],
              structuredContent: {
                kind: "memory_list",
                ok,
                entries: getOrderedMockMemories(),
                memoryStats: getMockMemoryStats(),
              },
            };
          } else if (name === "app_predict_next") {
            const convId = args?.conversationId;
            const draftHint = String(args?.draftHint || "").trim();
            const isDraftExpand = Boolean(draftHint);
            const draftMode =
              args?.draftMode ||
              (draftHint.length > 25 || draftHint.includes("\n") ? "polish" : isDraftExpand ? "expand" : "");
            const track = String(args?.track || "default");
            const reqModel =
              track === "fast" ? FAST_TRACK_MODEL : args?.model || mockPrefs.model;
            const tPath = convId ? getTranscriptPath(convId, brainDir) : null;
            const tSummary = tPath ? inspectTranscriptSummary(tPath) : null;
            const stepAnchor =
              typeof tSummary?.latestReadyPlannerStepIndex === "number"
                ? tSummary.latestReadyPlannerStepIndex
                : typeof tSummary?.latestStepIndex === "number"
                  ? tSummary.latestStepIndex
                  : 34;

            if (track === "fast") {
              await wait(30);
            } else if (track === "deep") {
              await wait(260 + extraDeepDelayMs);
            } else if (reqModel === "gemini-4-carbon") {
              await wait(380);
            }

            const modelMeta =
              MODEL_OPTIONS.find((m) => m.id === reqModel) || { shortLabel: reqModel };
            const fastTopText =
              stepAnchor >= 40
                ? FAST_40_TOP1
                : stepAnchor >= 38
                  ? FAST_38_TOP1
                  : stepAnchor >= 36
                    ? FAST_36_TOP1
                    : FAST_34_TOP1;
            const deepTopText =
              stepAnchor >= 40
                ? DEEP_40_STALE_TOP1
                : stepAnchor >= 38
                  ? DEEP_38_STALE_TOP1
                  : stepAnchor >= 36
                    ? DEEP_36_TOP1
                    : DEEP_34_TOP1;
            if (track === "deep") {
              deepCompletedSteps.push(stepAnchor);
            }
            result = {
              content: [{ type: "text", text: "predicted" }],
              structuredContent: {
                kind: "prediction_result",
                conversationId: convId || null,
                track,
                model: reqModel,
                modelLabel: modelMeta.shortLabel || reqModel,
                apiUsed: "interactions",
                thinkingLevel:
                  track === "fast"
                    ? "minimal"
                    : args?.thinkingLevel || mockPrefs.thinkingLevel,
                effectiveThinkingLevel:
                  track === "fast"
                    ? "minimal"
                    : args?.thinkingLevel || mockPrefs.thinkingLevel,
                lengthMode: args?.lengthMode || mockPrefs.lengthMode,
                draftMode,
                domains: ["engineering"],
                domainLabels: ["代码研发"],
                durationMs:
                  track === "fast"
                    ? 30
                    : track === "deep"
                      ? 260 + extraDeepDelayMs
                      : reqModel === "gemini-4-carbon"
                        ? 380
                        : 120,
                scene:
                  draftMode === "polish"
                    ? "draft_polish"
                    : isDraftExpand
                      ? "draft_expand"
                      : "verify_or_probe",
                isDraftExpand,
                aiClosingHook: "方案已就绪，要不要直接开工？",
                basedOnStepIndex: stepAnchor,
                latestStepIndex: stepAnchor,
                turnCountUsed: 5,
                generatedAt: new Date().toISOString(),
                fromCache: false,
                candidates: isDraftExpand
                  ? [
                      { kind: "rank_1", label: draftMode === "polish" ? "★ 精炼直发" : "★ 直白扩写", text: `关于${draftHint}，按最小方案加个兜底。` },
                      { kind: "rank_2", label: "追问证据", text: `${draftHint}现在实测怎么表现？贴日志。` },
                      { kind: "rank_3", label: "收束范围", text: `只处理${draftHint}这一处，别改别的。` },
                      { kind: "rank_4", label: "补齐验证", text: `给${draftHint}补一条离线测试。` },
                    ]
                  : track === "fast"
                    ? [
                        { kind: "rank_1", label: "★ 极速首推", text: fastTopText },
                        { kind: "rank_2", label: "追问边界", text: "极速初稿：断网或异常时会怎么表现？" },
                        { kind: "rank_3", label: "收束范围", text: "极速初稿：先只改这一个模块。" },
                        { kind: "rank_4", label: "核对清单", text: "极速初稿：跑完贴一下 diff 清单。" },
                      ]
                    : track === "deep"
                      ? [
                          { kind: "rank_1", label: "★ 直接拍板", text: deepTopText },
                          { kind: "rank_2", label: "追问边界", text: "这处断网或没权限时会怎样？" },
                          { kind: "rank_3", label: "收束范围", text: "先别动无关文件，只改这一个模块。" },
                          { kind: "rank_4", label: "核对清单", text: "测完把改动清单贴一下直接 commit。" },
                        ]
                      : reqModel === "gemini-4-carbon"
                        ? [
                            { kind: "rank_1", label: "★ 迟到旧响应", text: "STALE_CARBON_RESPONSE_MUST_BE_DROPPED" },
                            { kind: "rank_2", label: "备选", text: "STALE_2" },
                            { kind: "rank_3", label: "备选", text: "STALE_3" },
                            { kind: "rank_4", label: "备选", text: "STALE_4" },
                          ]
                        : reqModel === "gemini-3.8-flash"
                          ? [
                              { kind: "rank_1", label: "★ 新模型响应", text: "FRESH_38_FLASH_RESPONSE_WINS" },
                              { kind: "rank_2", label: "追问边界", text: "这处断网或没权限时会怎样？" },
                              { kind: "rank_3", label: "收束范围", text: "先别动无关文件，只改这一个模块。" },
                              { kind: "rank_4", label: "核对清单", text: "测完把改动清单贴一下直接 commit。" },
                            ]
                          : [
                              { kind: "rank_1", label: "★ 直接拍板", text: DEEP_34_TOP1 },
                              { kind: "rank_2", label: "追问边界", text: "这处断网或没权限时会怎样？" },
                              { kind: "rank_3", label: "收束范围", text: "先别动无关文件，只改这一个模块。" },
                              { kind: "rank_4", label: "核对清单", text: "测完把改动清单贴一下直接 commit。" },
                            ],
              },
            };
          } else {
            throw new Error(`未知测试工具: ${name}`);
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              isError: true,
              content: [{ type: "text", text: String(err?.message || err) }],
            })
          );
        }
      });
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const tmpUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "npp-chrome-"));
  const chromeArgs = [
    "--headless=new",
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-extensions",
    "--disable-background-networking",
    "--site-per-process",
    ...(process.platform === "linux"
      ? ["--no-sandbox", "--disable-dev-shm-usage", "--password-store=basic"]
      : []),
    `--user-data-dir=${tmpUserDataDir}`,
    "about:blank",
  ];
  const chrome = spawn(browserPath, chromeArgs, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stderrBuf = "";
  const debugPortPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`浏览器未在超时内开启调试端口: ${stderrBuf}`)),
      25_000
    );
    chrome.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const m = stderrBuf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
    chrome.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`浏览器提前退出 code=${code}: ${stderrBuf}`));
    });
  });

  let cdp = null;
  let iframeCdp = null;
  try {
    const debugPort = await debugPortPromise;
    const targets = await httpGetJson(`http://127.0.0.1:${debugPort}/json/list`);
    const pageTarget = targets.find((t) => t.type === "page") || targets[0];
    assert.ok(pageTarget?.webSocketDebuggerUrl);

    cdp = createCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.ready;

    const exceptions = [];
    cdp.on("Runtime.exceptionThrown", (params) => {
      exceptions.push(
        params?.exceptionDetails?.exception?.description ||
          params?.exceptionDetails?.text ||
          JSON.stringify(params)
      );
    });

    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.navigate", { url: baseUrl });

    const evalHost = async (expression) => {
      const r = await cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.exceptionDetails) {
        throw new Error(
          r.exceptionDetails.exception?.description || r.exceptionDetails.text
        );
      }
      return r.result?.value;
    };

    let handshakeOk = false;
    for (let i = 0; i < 80; i++) {
      try {
        if (await evalHost("Boolean(window.__e2e && window.__e2e.initialized)")) {
          handshakeOk = true;
          break;
        }
      } catch {
        // ignore navigation race
      }
      await wait(100);
    }
    assert.equal(handshakeOk, true, `握手失败: ${exceptions.join(" | ")}`);

    let iframeTarget = null;
    for (let i = 0; i < 50; i++) {
      const list = await httpGetJson(`http://127.0.0.1:${debugPort}/json/list`);
      iframeTarget = list.find(
        (t) => t.type === "iframe" && String(t.url || "").includes("srcdoc")
      );
      if (iframeTarget?.webSocketDebuggerUrl) break;
      await wait(100);
    }
    assert.ok(iframeTarget?.webSocketDebuggerUrl);

    iframeCdp = createCdpClient(iframeTarget.webSocketDebuggerUrl);
    await iframeCdp.ready;
    iframeCdp.on("Runtime.exceptionThrown", (params) => {
      exceptions.push(
        params?.exceptionDetails?.exception?.description ||
          params?.exceptionDetails?.text ||
          JSON.stringify(params)
      );
    });
    await iframeCdp.send("Runtime.enable");

    const evalIframe = async (expression) => {
      const r = await iframeCdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (r.exceptionDetails) {
        throw new Error(
          r.exceptionDetails.exception?.description || r.exceptionDetails.text
        );
      }
      return r.result?.value;
    };

    // 双轨路径 A（无交互静默升级）：首屏并发 fast(~30ms) + deep(~260ms)，无交互时静默升级为深度版且不弹横幅
    let readySnapshot = null;
    for (let i = 0; i < 60; i++) {
      readySnapshot = await evalIframe(`(() => {
        const cards = [...document.querySelectorAll(".card")];
        return {
          statusText: document.getElementById("status-text")?.textContent || "",
          selectVal: document.getElementById("session-select")?.value || "",
          optionCount: document.getElementById("session-select")?.options?.length || 0,
          cardCount: cards.length,
          activeIdx: cards.findIndex((c) => c.classList.contains("active")),
          cardTexts: cards.map((c) => c.querySelector(".card-text")?.textContent || ""),
          inputVal: document.getElementById("composer-input")?.value || "",
          upgradeVisible: document.getElementById("upgrade-banner")?.classList.contains("visible") || false,
        };
      })()`);
      if (
        readySnapshot.cardCount === 4 &&
        readySnapshot.cardTexts[0] === DEEP_34_TOP1 &&
        readySnapshot.statusText.includes("4 Hydrogen") &&
        !readySnapshot.statusText.includes("极速初稿")
      ) {
        break;
      }
      await wait(80);
    }

    const initTracks = await evalHost(
      "window.__e2e.toolCalls.filter(c => c.name === 'app_predict_next').map(c => c.args?.track)"
    );
    assert.ok(initTracks.includes("fast"), `双轨首屏必须并发触发 fast 轨: ${JSON.stringify(initTracks)}`);
    assert.ok(initTracks.includes("deep"), `双轨首屏必须并发触发 deep 轨: ${JSON.stringify(initTracks)}`);
    assert.equal(readySnapshot.selectVal, FIXTURE_IDS.mainReady);
    assert.ok(readySnapshot.statusText.includes("已绑定"));
    assert.equal(readySnapshot.optionCount, 3);
    assert.equal(readySnapshot.cardCount, 4);
    assert.equal(readySnapshot.activeIdx, 0);
    assert.equal(readySnapshot.cardTexts[0], DEEP_34_TOP1, "无交互时应静默升级为深度版候选");
    assert.equal(readySnapshot.inputVal, DEEP_34_TOP1);
    assert.equal(readySnapshot.upgradeVisible, false, "静默升级后不得弹出切换横幅");

    // 物理防闪烁验证：静默升级后跨越自动轮询 + 4 次 Tab 切换 DOM 节点不被重建
    await evalIframe(`document.querySelectorAll(".card")[0].__stableToken = "keep_alive";`);
    const beforePolls = await evalHost(
      "window.__e2e.toolCalls.filter(c => c.name === 'app_poll_state').length"
    );
    await wait(2900);
    const afterPolls = await evalHost(
      "window.__e2e.toolCalls.filter(c => c.name === 'app_poll_state').length"
    );
    assert.ok(afterPolls > beforePolls);

    for (const expectedIdx of [1, 2, 3, 0]) {
      const snap = await evalIframe(`(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
        const cards = [...document.querySelectorAll(".card")];
        return {
          activeIdx: cards.findIndex((c) => c.classList.contains("active")),
          inputVal: document.getElementById("composer-input").value,
          stableToken: cards[0]?.__stableToken || "",
        };
      })()`);
      assert.equal(snap.activeIdx, expectedIdx);
      assert.equal(snap.inputVal, readySnapshot.cardTexts[expectedIdx]);
      assert.equal(snap.stableToken, "keep_alive");
    }

    // 双轨路径 B（交互锁 + 提示横幅）：推进到 step #36 触发双轨，快轨到达瞬间触发 pointerenter 锁卡，慢轨到达后弹 #upgrade-banner 且不偷换卡片，点 #btn-apply-deep 才切换
    const mainTranscriptPath = getTranscriptPath(FIXTURE_IDS.mainReady, brainDir);
    fs.appendFileSync(
      mainTranscriptPath,
      `\n${JSON.stringify({
        step_index: 35,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(Date.parse("2026-12-25T08:50:00Z")).toISOString(),
        content: "<USER_REQUEST>\n第8轮用户提问：请跑一遍双轨回归验证\n</USER_REQUEST>",
      })}\n${JSON.stringify({
        step_index: 36,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(Date.parse("2026-12-25T08:50:05Z")).toISOString(),
        content: "第8轮AI最终结论回复：双轨逻辑已实现，是否补全浏览器端到端回归？",
      })}`,
      "utf8"
    );

    const fastLockedSnap = await evalIframe(`new Promise((resolve, reject) => {
      const area = document.getElementById("candidates-area");
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error("等待 step #36 极速初稿渲染超时"));
      }, 4000);
      const observer = new MutationObserver(() => {
        const topText = document.querySelectorAll(".card-text")[0]?.textContent || "";
        if (topText === ${JSON.stringify(FAST_36_TOP1)}) {
          clearTimeout(timer);
          observer.disconnect();
          const statusDuringFast = document.getElementById("status-text")?.textContent || "";
          // 在深思轨仍在飞行中立即触发 pointerenter 锁卡
          area.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false }));
          resolve({ topText, statusDuringFast });
        }
      });
      observer.observe(area, { childList: true, subtree: true, characterData: true });
      document.dispatchEvent(new Event("visibilitychange"));
    })`);
    assert.equal(fastLockedSnap.topText, FAST_36_TOP1);
    assert.ok(
      fastLockedSnap.statusDuringFast.includes("极速初稿"),
      `快轨先出时状态栏应提示极速初稿(深思中…): ${fastLockedSnap.statusDuringFast}`
    );

    let lockedBannerSnap = null;
    for (let i = 0; i < 40; i++) {
      lockedBannerSnap = await evalIframe(`({
        bannerVisible: document.getElementById("upgrade-banner")?.classList.contains("visible") || false,
        bannerText: document.getElementById("upgrade-text")?.textContent || "",
        topText: document.querySelectorAll(".card-text")[0]?.textContent || "",
        inputVal: document.getElementById("composer-input")?.value || "",
      })`);
      if (lockedBannerSnap.bannerVisible) break;
      await wait(50);
    }
    assert.equal(lockedBannerSnap.bannerVisible, true, "交互锁生效后深思轨就绪必须弹出 #upgrade-banner");
    assert.ok(lockedBannerSnap.bannerText.includes("4 Hydrogen"));
    assert.equal(
      lockedBannerSnap.topText,
      FAST_36_TOP1,
      "交互锁必须阻止深思轨静默覆写当前卡片"
    );
    assert.equal(lockedBannerSnap.inputVal, FAST_36_TOP1);

    // 点击 #btn-apply-deep 应用深度版候选
    await evalIframe(`document.getElementById("btn-apply-deep").click();`);
    const appliedDeepSnap = await evalIframe(`({
      bannerVisible: document.getElementById("upgrade-banner")?.classList.contains("visible") || false,
      topText: document.querySelectorAll(".card-text")[0]?.textContent || "",
      inputVal: document.getElementById("composer-input")?.value || "",
      statusText: document.getElementById("status-text")?.textContent || "",
    })`);
    assert.equal(appliedDeepSnap.bannerVisible, false, "点击切换深度版后横幅应收起");
    assert.equal(appliedDeepSnap.topText, DEEP_36_TOP1, "点击切换深度版后应渲染深度候选");
    assert.equal(appliedDeepSnap.inputVal, DEEP_36_TOP1);
    assert.ok(appliedDeepSnap.statusText.includes("基于 step #36"));
    assert.ok(appliedDeepSnap.statusText.includes("4 Hydrogen"));

    // #memory-drawer 抽屉验证：点击 #memory-badge 展开、关闭双轨开关、钉选与删除记忆条目
    await evalIframe(`document.getElementById("memory-badge").click();`);
    let drawerSnap = null;
    for (let i = 0; i < 30; i++) {
      drawerSnap = await evalIframe(`({
        open: document.getElementById("memory-drawer")?.classList.contains("open") || false,
        dualChecked: document.getElementById("chk-dual-track")?.checked ?? null,
        itemIds: [...document.querySelectorAll("#memory-list .memory-item")].map(el => el.dataset.id),
      })`);
      if (drawerSnap.open && drawerSnap.itemIds.length === 2) break;
      await wait(60);
    }
    assert.equal(drawerSnap.open, true, "点击 #memory-badge 应展开 #memory-drawer");
    assert.equal(drawerSnap.dualChecked, true);
    assert.deepEqual(drawerSnap.itemIds, ["mem_seed_2", "mem_seed_1"]);

    // 记忆抽屉防重建校验：展开状态下触发轮询不得销毁重建 #memory-list DOM 节点
    await evalIframe(`document.querySelector("#memory-list .memory-item").__memStable = "keep_drawer";`);
    const beforeDrawerPolls = await evalHost(
      "window.__e2e.toolCalls.filter(c => c.name === 'app_poll_state').length"
    );
    await evalIframe(`document.dispatchEvent(new Event("visibilitychange"));`);
    for (let i = 0; i < 20; i++) {
      const curPolls = await evalHost(
        "window.__e2e.toolCalls.filter(c => c.name === 'app_poll_state').length"
      );
      if (curPolls > beforeDrawerPolls) break;
      await wait(50);
    }
    assert.equal(
      await evalIframe(`document.querySelector("#memory-list .memory-item")?.__memStable || ""`),
      "keep_drawer",
      "轮询状态未变时 #memory-list DOM 不得重建"
    );

    // 切换 #chk-dual-track 为关闭 -> 调用 app_save_prefs({ dualTrack: false })
    await evalIframe(`(() => {
      const chk = document.getElementById("chk-dual-track");
      chk.checked = false;
      chk.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    let dualTrackSaveCall = null;
    for (let i = 0; i < 30; i++) {
      dualTrackSaveCall = await evalHost(
        "window.__e2e.toolCalls.find(c => c.name === 'app_save_prefs' && c.args?.dualTrack === false) || null"
      );
      if (dualTrackSaveCall) break;
      await wait(60);
    }
    assert.ok(dualTrackSaveCall, "关闭 #chk-dual-track 必须调用 app_save_prefs({ dualTrack: false })");

    // 钉选第二条 mem_seed_1 -> 调 app_manage_memory({ action: "pin", id: "mem_seed_1" }) 并置顶高亮
    await evalIframe(`document.querySelector('#memory-list .memory-item[data-id="mem_seed_1"] .mem-icon-btn.pin').click();`);
    let pinnedDrawerSnap = null;
    for (let i = 0; i < 30; i++) {
      pinnedDrawerSnap = await evalIframe(`(() => {
        const items = [...document.querySelectorAll("#memory-list .memory-item")];
        return {
          firstId: items[0]?.dataset.id || "",
          firstPinned: items[0]?.classList.contains("pinned") || false,
          firstPinIcon: items[0]?.querySelector(".mem-icon-btn.pin")?.textContent || "",
          firstTag: items[0]?.querySelector(".memory-tag")?.textContent || "",
          count: items.length,
        };
      })()`);
      if (pinnedDrawerSnap.firstId === "mem_seed_1" && pinnedDrawerSnap.firstPinned) break;
      await wait(60);
    }
    assert.equal(pinnedDrawerSnap.firstId, "mem_seed_1");
    assert.equal(pinnedDrawerSnap.firstPinned, true);
    assert.equal(pinnedDrawerSnap.firstPinIcon, "📌");
    assert.equal(pinnedDrawerSnap.firstTag, "黄金");
    const pinToolCall = await evalHost(
      "window.__e2e.toolCalls.find(c => c.name === 'app_manage_memory' && c.args?.action === 'pin' && c.args?.id === 'mem_seed_1') || null"
    );
    assert.ok(pinToolCall, "点击钉选按钮应调用 app_manage_memory(pin)");

    // 删除 mem_seed_2 -> 调 app_manage_memory({ action: "delete", id: "mem_seed_2" }) 且列表仅剩 1 条
    await evalIframe(`document.querySelector('#memory-list .memory-item[data-id="mem_seed_2"] .mem-icon-btn.del').click();`);
    let deletedDrawerIds = [];
    for (let i = 0; i < 30; i++) {
      deletedDrawerIds = await evalIframe(
        `[...document.querySelectorAll("#memory-list .memory-item")].map(el => el.dataset.id)`
      );
      if (deletedDrawerIds.length === 1) break;
      await wait(60);
    }
    assert.deepEqual(deletedDrawerIds, ["mem_seed_1"]);
    const delToolCall = await evalHost(
      "window.__e2e.toolCalls.find(c => c.name === 'app_manage_memory' && c.args?.action === 'delete' && c.args?.id === 'mem_seed_2') || null"
    );
    assert.ok(delToolCall, "点击删除按钮应调用 app_manage_memory(delete)");

    // 收起记忆抽屉
    await evalIframe(`document.getElementById("btn-close-memory").click();`);
    assert.equal(
      await evalIframe(`document.getElementById("memory-drawer").classList.contains("open")`),
      false
    );

    // 6 键常用语键盘：核对新 6 键顺序、左键直发（不清空草稿）、右键 / Shift+单击填入输入框不直发
    const keyLabels = await evalIframe(
      `[...document.querySelectorAll("#keypad-grid .key-btn")].map(b => b.textContent)`
    );
    assert.deepEqual(keyLabels, [
      "确认开工",
      "继续",
      "说人话",
      "自查 Review",
      "你实测了吗",
      "先拷问方案",
    ]);

    // 右键第 6 键「先拷问方案」-> 只填入输入框，绝不发送，并清除候选卡片高亮
    const ctxMenuNotCanceled = await evalIframe(`document.querySelectorAll("#keypad-grid .key-btn")[5].dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true })
    )`);
    assert.equal(ctxMenuNotCanceled, false, "contextmenu 事件应被 preventDefault 拦截");
    await wait(80);
    assert.equal(await evalHost("window.__e2e.sentMessages.length"), 0, "右键不得直发");
    assert.equal(
      await evalIframe(`document.getElementById("composer-input").value`),
      "先别动手，逐个追问我把未定决策和风险拍板清楚再改。",
      "右键应填入完整内容到输入框"
    );
    assert.equal(
      await evalIframe(`document.querySelectorAll(".card.active").length`),
      0,
      "右键填入常用语后应清除候选卡片高亮"
    );

    // 清除高亮后再按 Tab，应能重新选中第 1 张卡片
    const tabRestoredIdx = await evalIframe(`(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      return [...document.querySelectorAll(".card")].findIndex((c) => c.classList.contains("active"));
    })()`);
    assert.equal(tabRestoredIdx, 0, "高亮清零后再按 Tab 应重新选中第 1 张卡片");

    // Shift+单击第 1 键「确认开工」-> 只填入输入框，绝不发送，并清除候选卡片高亮
    await evalIframe(`(() => {
      document.querySelectorAll("#keypad-grid .key-btn")[0].dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, shiftKey: true })
      );
    })()`);
    await wait(80);
    assert.equal(await evalHost("window.__e2e.sentMessages.length"), 0, "Shift+单击不得直发");
    assert.equal(
      await evalIframe(`document.getElementById("composer-input").value`),
      "确认，就按推荐方案直接开工。"
    );
    assert.equal(
      await evalIframe(`document.querySelectorAll(".card.active").length`),
      0,
      "Shift+单击填入常用语后应清除候选卡片高亮"
    );

    // 左键单击第 2 键「继续」-> 立即直发且不清空草稿
    await evalIframe(`(() => {
      const input = document.getElementById("composer-input");
      input.value = "断网超时";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelectorAll("#keypad-grid .key-btn")[1].click();
    })()`);
    let sentMsgs = [];
    for (let i = 0; i < 30; i++) {
      sentMsgs = await evalHost("window.__e2e.sentMessages");
      if (sentMsgs.length > 0) break;
      await wait(100);
    }
    assert.equal(sentMsgs.length, 1);
    assert.equal(sentMsgs[0]?.content?.[0]?.text, "继续");
    const afterQuickPhraseDraft = await evalIframe(`({
      inputVal: document.getElementById("composer-input").value,
      refreshLabel: document.getElementById("btn-refresh").textContent,
    })`);
    assert.equal(afterQuickPhraseDraft.inputVal, "断网超时", "单击常用语直发不应清空草稿");
    assert.equal(afterQuickPhraseDraft.refreshLabel, "按草稿扩写");

    // 按草稿扩写验证
    await evalIframe(`document.getElementById("btn-refresh").click();`);
    let expandCall = null;
    for (let i = 0; i < 30; i++) {
      expandCall = await evalHost(
        "window.__e2e.toolCalls.find(c => c.name === 'app_predict_next' && c.args?.draftHint === '断网超时') || null"
      );
      if (expandCall) break;
      await wait(100);
    }
    assert.ok(expandCall, "应调用 app_predict_next 并传入 draftHint");

    // 顶栏模型切换 -> 调 app_save_prefs 并用新模型重新预测
    await evalIframe(`(() => {
      const ms = document.getElementById("model-select");
      ms.value = "gemini-3-flash-preview";
      ms.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    let modelSaveCall = null;
    for (let i = 0; i < 30; i++) {
      modelSaveCall = await evalHost(
        "window.__e2e.toolCalls.find(c => c.name === 'app_save_prefs' && c.args?.model === 'gemini-3-flash-preview') || null"
      );
      if (modelSaveCall) break;
      await wait(100);
    }
    assert.ok(modelSaveCall, "切换模型应持久化调用 app_save_prefs");

    // 思考深度切换 -> 调 app_save_prefs({ thinkingLevel: "high" }) 并传给 app_predict_next
    await evalIframe(`(() => {
      const ts = document.getElementById("thinking-select");
      ts.value = "high";
      ts.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    let thinkingSaveCall = null;
    for (let i = 0; i < 30; i++) {
      thinkingSaveCall = await evalHost(
        "window.__e2e.toolCalls.find(c => c.name === 'app_save_prefs' && c.args?.thinkingLevel === 'high') || null"
      );
      if (thinkingSaveCall) break;
      await wait(100);
    }
    assert.ok(thinkingSaveCall, "切换思考深度应持久化调用 app_save_prefs");
    let thinkingPredictCall = null;
    for (let i = 0; i < 30; i++) {
      thinkingPredictCall = await evalHost(
        "window.__e2e.toolCalls.find(c => c.name === 'app_predict_next' && c.args?.thinkingLevel === 'high') || null"
      );
      if (thinkingPredictCall) break;
      await wait(100);
    }
    assert.ok(thinkingPredictCall, "切换思考深度应透传给 app_predict_next");

    // 竞态抢占验证：先切到慢响应 4-carbon（380ms），飞行途中立即切到 3.8-flash，确保新请求不被吞且迟到旧结果被丢弃
    await evalIframe(`(() => {
      const input = document.getElementById("composer-input");
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const ms = document.getElementById("model-select");
      ms.value = "gemini-4-carbon";
      ms.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await wait(60);
    await evalIframe(`(() => {
      const ms = document.getElementById("model-select");
      ms.value = "gemini-3.8-flash";
      ms.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    let freshWinner = "";
    for (let i = 0; i < 30; i++) {
      freshWinner = await evalIframe(
        `document.querySelectorAll(".card-text")[0]?.textContent || ""`
      );
      if (freshWinner === "FRESH_38_FLASH_RESPONSE_WINS") break;
      await wait(50);
    }
    assert.equal(freshWinner, "FRESH_38_FLASH_RESPONSE_WINS", "飞行中切换模型的新请求不应被吞掉");
    await wait(450);
    const afterStaleArrival = await evalIframe(
      `document.querySelectorAll(".card-text")[0]?.textContent || ""`
    );
    assert.equal(
      afterStaleArrival,
      "FRESH_38_FLASH_RESPONSE_WINS",
      "迟到的旧模型响应必须被请求序号丢弃，不得覆盖新结果"
    );

    // 详略档位切换 -> 持久化并透传给 app_predict_next
    await evalIframe(`(() => {
      const ls = document.getElementById("length-select");
      ls.value = "deep";
      ls.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    let lenSaveCall = null;
    for (let i = 0; i < 30; i++) {
      lenSaveCall = await evalHost(
        "window.__e2e.toolCalls.find(c => c.name === 'app_save_prefs' && c.args?.lengthMode === 'deep') || null"
      );
      if (lenSaveCall) break;
      await wait(100);
    }
    assert.ok(lenSaveCall, "切换详略档位应持久化调用 app_save_prefs");

    // 长口语草稿 (>25字) -> 按钮自动变为「专业润色」并支持 Alt+Enter 触发 draftMode=polish
    const polishLabel = await evalIframe(`(() => {
      const input = document.getElementById("composer-input");
      input.value = "我觉得这段逻辑现在写得太散了，你能不能帮我重新按模块整理清楚再跑一遍测试给我看";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const label = document.getElementById("btn-refresh").textContent;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", altKey: true, bubbles: true, cancelable: true }));
      return label;
    })()`);
    assert.equal(polishLabel, "专业润色", ">25 字长口语草稿按钮应自动切换为「专业润色」");
    let polishCall = null;
    for (let i = 0; i < 30; i++) {
      polishCall = await evalHost(
        "window.__e2e.toolCalls.find(c => c.name === 'app_predict_next' && c.args?.draftMode === 'polish') || null"
      );
      if (polishCall) break;
      await wait(100);
    }
    assert.ok(polishCall, "Alt+Enter 应触发长口语专业润色调用");

    // 润色完成且输入框保留原草稿时，不应假高亮第 1 张卡；按一下 Tab 必须精准落到第 1 张（索引 0）
    let polishDone = false;
    for (let i = 0; i < 30; i++) {
      polishDone = await evalIframe(
        `document.querySelectorAll(".card-tag")[0]?.textContent?.includes("精炼直发") || false`
      );
      if (polishDone) break;
      await wait(80);
    }
    assert.equal(polishDone, true);
    const activeAfterPolish = await evalIframe(`document.querySelectorAll(".card.active").length`);
    assert.equal(activeAfterPolish, 0, "保留用户草稿时第 1 张卡不得假高亮");

    // P1-2 + P2-1 E2E：验证选择器切换均传 forceRefresh: false 复用缓存；且在专业润色草稿卡片展示时切 #length-select 与 #chk-dual-track 后跨 >2700ms 真实 pollOnce 周期绝不被自动双轨冲掉
    const selectorPredictCalls = await evalHost(
      `window.__e2e.toolCalls.filter(c => c.name === 'app_predict_next' && c.args?.track === 'default' && !c.args?.draftHint)`
    );
    assert.ok(
      selectorPredictCalls.length >= 3,
      `应记录至少 3 次选择器切换触发的预测调用: ${selectorPredictCalls.length}`
    );
    assert.ok(
      selectorPredictCalls.every((c) => c.args?.forceRefresh === false),
      `所有模型/思考/详略选择器切换必须传 forceRefresh: false 以复用服务端缓存: ${JSON.stringify(selectorPredictCalls.map((c) => c.args))}`
    );

    await evalIframe(`(() => {
      const ls = document.getElementById("length-select");
      ls.value = "concise";
      ls.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    let concisePolishCall = null;
    for (let i = 0; i < 30; i++) {
      concisePolishCall = await evalHost(
        `window.__e2e.toolCalls.find(c => c.name === 'app_predict_next' && c.args?.lengthMode === 'concise' && c.args?.draftMode === 'polish') || null`
      );
      if (concisePolishCall) break;
      await wait(80);
    }
    assert.ok(concisePolishCall, "润色状态下切 #length-select 应以新详略档位重新润色草稿");
    assert.equal(
      concisePolishCall.args?.forceRefresh,
      false,
      "切 #length-select 必须传 forceRefresh: false"
    );
    let concisePolishApplied = false;
    for (let i = 0; i < 30; i++) {
      concisePolishApplied = await evalIframe(`(() => {
        const st = document.getElementById("status-text");
        const tag = document.querySelectorAll(".card-tag")[0]?.textContent || "";
        return Boolean(st?.title?.includes("len:concise") && tag.includes("精炼直发"));
      })()`);
      if (concisePolishApplied) break;
      await wait(80);
    }
    assert.equal(concisePolishApplied, true, "切 #length-select 后应完成 concise 档位专业润色渲染");

    // 展开记忆抽屉把 #chk-dual-track 切回开启，验证 ~2.8s 提示且同步 readyKey 后跨越真实 2.5s pollOnce 不冲掉润色卡片
    await evalIframe(`document.getElementById("memory-badge").click();`);
    await evalIframe(`(() => {
      const chk = document.getElementById("chk-dual-track");
      chk.checked = true;
      chk.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    let dualTrackReenableCall = null;
    for (let i = 0; i < 30; i++) {
      dualTrackReenableCall = await evalHost(
        `window.__e2e.toolCalls.find(c => c.name === 'app_save_prefs' && c.args?.dualTrack === true) || null`
      );
      if (dualTrackReenableCall) break;
      await wait(60);
    }
    assert.ok(dualTrackReenableCall, "重新勾选 #chk-dual-track 必须调用 app_save_prefs({ dualTrack: true })");
    let dualToastText = "";
    for (let i = 0; i < 30; i++) {
      dualToastText = await evalIframe(`document.getElementById("toast-msg")?.textContent || ""`);
      if (dualToastText.includes("~2.8s先出")) break;
      await wait(60);
    }
    assert.ok(
      dualToastText.includes("~2.8s先出"),
      `开启双轨 toast 应显示统一耗时文案 ~2.8s先出，实际: ${dualToastText}`
    );
    await evalIframe(`document.getElementById("btn-close-memory").click();`);

    const p12BeforePolls = await evalHost(
      `window.__e2e.toolCalls.filter(c => c.name === 'app_poll_state').length`
    );
    const p12BeforePredicts = await evalHost(
      `window.__e2e.toolCalls.filter(c => c.name === 'app_predict_next').length`
    );
    const p12PolishedTopText = await evalIframe(
      `document.querySelectorAll(".card-text")[0]?.textContent || ""`
    );
    await wait(2800);
    const p12AfterPolls = await evalHost(
      `window.__e2e.toolCalls.filter(c => c.name === 'app_poll_state').length`
    );
    const p12AfterPredicts = await evalHost(
      `window.__e2e.toolCalls.filter(c => c.name === 'app_predict_next').length`
    );
    assert.ok(
      p12AfterPolls > p12BeforePolls,
      `等待 2800ms 应至少触发一次真实 pollOnce (before=${p12BeforePolls}, after=${p12AfterPolls})`
    );
    assert.equal(
      p12AfterPredicts,
      p12BeforePredicts,
      "润色草稿展示期间切 #length-select 与 #chk-dual-track 后，pollOnce 绝不得触发自动双轨预测冲掉卡片"
    );
    const p12AfterSnap = await evalIframe(`({
      firstTag: document.querySelectorAll(".card-tag")[0]?.textContent || "",
      firstText: document.querySelectorAll(".card-text")[0]?.textContent || "",
      statusText: document.getElementById("status-text")?.textContent || "",
    })`);
    assert.ok(p12AfterSnap.firstTag.includes("精炼直发"), "跨 pollOnce 周期后应保持润色卡片标签");
    assert.equal(p12AfterSnap.firstText, p12PolishedTopText, "跨 pollOnce 周期后润色卡片正文不得被覆写");
    assert.ok(p12AfterSnap.statusText.includes("专业润色"), "跨 pollOnce 周期后状态栏应保持专业润色");

    const firstTabIdx = await evalIframe(`(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
      return [...document.querySelectorAll(".card")].findIndex((c) => c.classList.contains("active"));
    })()`);
    assert.equal(firstTabIdx, 0, "润色后首次按 Tab 必须精准填入第 1 张卡片而非跳过到第 2 张");

    // Alt+2 选卡 + Alt+单击常用语追加到末尾
    await evalIframe(`(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "2", altKey: true, bubbles: true, cancelable: true }));
      document.querySelectorAll("#keypad-grid .key-btn")[2].dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, altKey: true })
      );
    })()`);
    const appendedVal = await evalIframe(`document.getElementById("composer-input").value`);
    assert.ok(
      appendedVal.includes("说人话"),
      `Alt+单击常用语应追加到当前输入框末尾而非覆盖: ${appendedVal}`
    );

    // 卡片右上角「⚡直发」按钮单击 -> 立即直发且上报 exact_hit 私有反馈
    const beforeCardSendCount = (await evalHost("window.__e2e.sentMessages")).length;
    await evalIframe(`document.querySelectorAll(".card-send-btn")[0].click();`);
    for (let i = 0; i < 30; i++) {
      sentMsgs = await evalHost("window.__e2e.sentMessages");
      if (sentMsgs.length > beforeCardSendCount) break;
      await wait(100);
    }
    assert.equal(sentMsgs.length, beforeCardSendCount + 1, "点击卡片「⚡直发」应立即发送");
    let fbCall = null;
    for (let i = 0; i < 30; i++) {
      fbCall = await evalHost(
        "window.__e2e.toolCalls.find(c => c.name === 'app_record_feedback' && c.args?.outcome === 'exact_hit') || null"
      );
      if (fbCall) break;
      await wait(100);
    }
    assert.ok(fbCall, "卡片直发后应静默上报 exact_hit 记忆反馈");

    // P1-1 E2E：QWERTY 键盘 Alt+Shift+1 发出 key:"!", code:"Digit1" 时直接发送第 1 张候选卡并上报 exact_hit
    const altShiftTargetText = await evalIframe(
      `document.querySelectorAll(".card-text")[0]?.textContent || ""`
    );
    assert.ok(altShiftTargetText.length > 0, "第 1 张候选卡内容不能为空");
    const beforeAltShiftSentCount = (await evalHost("window.__e2e.sentMessages")).length;
    const beforeAltShiftExactFbCount = await evalHost(
      `window.__e2e.toolCalls.filter(c => c.name === 'app_record_feedback' && c.args?.outcome === 'exact_hit').length`
    );
    const altShiftNotCanceled = await evalIframe(`document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "!",
        code: "Digit1",
        altKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
    )`);
    assert.equal(altShiftNotCanceled, false, "Alt+Shift+1 (key='!', code='Digit1') 应被拦截处理");
    for (let i = 0; i < 30; i++) {
      sentMsgs = await evalHost("window.__e2e.sentMessages");
      if (sentMsgs.length > beforeAltShiftSentCount) break;
      await wait(80);
    }
    assert.equal(
      sentMsgs.length,
      beforeAltShiftSentCount + 1,
      "Alt+Shift+1 必须通过 app.sendMessage 直接发送候选 #1"
    );
    assert.equal(
      sentMsgs[sentMsgs.length - 1]?.content?.[0]?.text,
      altShiftTargetText,
      "Alt+Shift+1 发送内容必须精准匹配候选 #1"
    );
    let altShiftExactFb = null;
    for (let i = 0; i < 30; i++) {
      const exactFbs = await evalHost(
        `window.__e2e.toolCalls.filter(c => c.name === 'app_record_feedback' && c.args?.outcome === 'exact_hit')`
      );
      if (exactFbs.length > beforeAltShiftExactFbCount) {
        altShiftExactFb = exactFbs[exactFbs.length - 1];
        break;
      }
      await wait(80);
    }
    assert.ok(altShiftExactFb, "Alt+Shift+1 直发后必须上报 exact_hit 反馈");
    assert.equal(altShiftExactFb.args?.userReply, altShiftTargetText);

    // 内联自定义常用语验证
    await evalIframe(`(() => {
      document.getElementById("btn-edit-keypad").click();
      const firstRow = document.querySelector(".keypad-edit-row");
      firstRow.querySelector('[data-role="label"]').value = "跑单测";
      firstRow.querySelector('[data-role="text"]').value = "跑一下单测贴输出。";
      document.getElementById("btn-keypad-save").click();
    })()`);
    let keyLabel = "";
    for (let i = 0; i < 30; i++) {
      keyLabel = await evalIframe(
        `document.querySelectorAll("#keypad-grid .key-btn")[0]?.textContent || ""`
      );
      if (keyLabel === "跑单测") break;
      await wait(100);
    }
    assert.equal(keyLabel, "跑单测", "保存常用语后键盘按钮应即时更新");

    // Ctrl+Enter 直发
    const beforeCtrlEnterCount = (await evalHost("window.__e2e.sentMessages")).length;
    await evalIframe(`(() => {
      const input = document.getElementById("composer-input");
      input.value = "CtrlEnter直发";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true })
      );
    })()`);
    for (let i = 0; i < 30; i++) {
      sentMsgs = await evalHost("window.__e2e.sentMessages");
      if (sentMsgs.length > beforeCtrlEnterCount) break;
      await wait(100);
    }
    assert.equal(sentMsgs.length, beforeCtrlEnterCount + 1);
    assert.equal(sentMsgs[sentMsgs.length - 1]?.content?.[0]?.text, "CtrlEnter直发");

    // P1-3 E2E (A)：双轨 deep 飞行中主对话收到新消息变为 turnStatus="running" (latestReadyPlannerStepIndex=null) -> 立即取消飞行中的 deep，延迟到达后绝不覆写卡片或弹横幅
    extraDeepDelayMs = 600;
    fs.appendFileSync(
      mainTranscriptPath,
      `\n${JSON.stringify({
        step_index: 37,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(Date.parse("2026-12-25T08:51:00Z")).toISOString(),
        content: "<USER_REQUEST>\n第9轮用户提问：测试运行态取消在飞慢轨\n</USER_REQUEST>",
      })}\n${JSON.stringify({
        step_index: 38,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(Date.parse("2026-12-25T08:51:05Z")).toISOString(),
        content: "第9轮AI最终结论回复：准备好验证在飞慢轨取消。",
      })}`,
      "utf8"
    );

    const fast38Snap = await evalIframe(`new Promise((resolve, reject) => {
      const area = document.getElementById("candidates-area");
      const check = () => {
        const topText = document.querySelectorAll(".card-text")[0]?.textContent || "";
        if (topText === ${JSON.stringify(FAST_38_TOP1)}) {
          return {
            topText,
            statusText: document.getElementById("status-text")?.textContent || "",
          };
        }
        return null;
      };
      const immediate = check();
      if (immediate) return resolve(immediate);
      const timer = setTimeout(() => {
        observer.disconnect();
        clearInterval(kick);
        reject(new Error("等待 step #38 极速初稿超时"));
      }, 4500);
      const observer = new MutationObserver(() => {
        const hit = check();
        if (hit) {
          clearTimeout(timer);
          clearInterval(kick);
          observer.disconnect();
          resolve(hit);
        }
      });
      observer.observe(area, { childList: true, subtree: true, characterData: true });
      document.dispatchEvent(new Event("visibilitychange"));
      const kick = setInterval(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      }, 150);
    })`);
    assert.equal(fast38Snap.topText, FAST_38_TOP1);
    assert.ok(fast38Snap.statusText.includes("极速初稿"));

    // 趁 deep 轨仍在延迟飞行中，模拟用户在主聊天框发新消息使 app_poll_state 返回 running + readyStep=null
    forcedRunningForMainReady = true;
    let enteredRunningA = false;
    for (let i = 0; i < 30; i++) {
      await evalIframe(`document.dispatchEvent(new Event("visibilitychange"));`);
      const st = await evalIframe(`document.getElementById("status-text")?.textContent || ""`);
      if (st.includes("主对话执行中")) {
        enteredRunningA = true;
        break;
      }
      await wait(80);
    }
    assert.equal(enteredRunningA, true, "轮询返回 turnStatus=running 后状态栏应切为主对话执行中");

    // 等待延迟的 deep 请求真正响应完成并投递回浏览器，再校验旧结果被彻底丢弃
    for (let i = 0; i < 40; i++) {
      if (deepCompletedSteps.includes(38)) break;
      await wait(80);
    }
    assert.equal(deepCompletedSteps.includes(38), true, "step #38 延迟 deep 请求应已完成响应");
    await wait(200);
    const afterStaleDeep38 = await evalIframe(`({
      bannerVisible: document.getElementById("upgrade-banner")?.classList.contains("visible") || false,
      topText: document.querySelectorAll(".card-text")[0]?.textContent || "",
      statusText: document.getElementById("status-text")?.textContent || "",
    })`);
    assert.equal(afterStaleDeep38.bannerVisible, false, "主对话进入 running 后迟到 deep 绝不得弹出 #upgrade-banner");
    assert.equal(afterStaleDeep38.topText, FAST_38_TOP1, "主对话进入 running 后迟到 deep 绝不得覆写卡片");
    assert.ok(afterStaleDeep38.statusText.includes("主对话执行中"));
    assert.ok(!afterStaleDeep38.statusText.includes("极速初稿"));

    // P1-3 E2E (B)：#upgrade-banner 已展示时主对话变为 turnStatus="running" -> 必须立刻收起横幅且不覆写卡片
    forcedRunningForMainReady = false;
    extraDeepDelayMs = 0;
    fs.appendFileSync(
      mainTranscriptPath,
      `\n${JSON.stringify({
        step_index: 39,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(Date.parse("2026-12-25T08:52:00Z")).toISOString(),
        content: "<USER_REQUEST>\n第10轮用户提问：测试运行态收起已展示升级横幅\n</USER_REQUEST>",
      })}\n${JSON.stringify({
        step_index: 40,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(Date.parse("2026-12-25T08:52:05Z")).toISOString(),
        content: "第10轮AI最终结论回复：请验证升级横幅在主对话运行后自动收起。",
      })}`,
      "utf8"
    );

    const fast40Locked = await evalIframe(`new Promise((resolve, reject) => {
      const area = document.getElementById("candidates-area");
      const check = () => {
        const topText = document.querySelectorAll(".card-text")[0]?.textContent || "";
        if (topText === ${JSON.stringify(FAST_40_TOP1)}) {
          area.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false }));
          return { topText };
        }
        return null;
      };
      const immediate = check();
      if (immediate) return resolve(immediate);
      const timer = setTimeout(() => {
        observer.disconnect();
        clearInterval(kick);
        reject(new Error("等待 step #40 极速初稿超时"));
      }, 4500);
      const observer = new MutationObserver(() => {
        const hit = check();
        if (hit) {
          clearTimeout(timer);
          clearInterval(kick);
          observer.disconnect();
          resolve(hit);
        }
      });
      observer.observe(area, { childList: true, subtree: true, characterData: true });
      document.dispatchEvent(new Event("visibilitychange"));
      const kick = setInterval(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      }, 150);
    })`);
    assert.equal(fast40Locked.topText, FAST_40_TOP1);

    let banner40Shown = false;
    for (let i = 0; i < 40; i++) {
      banner40Shown = await evalIframe(
        `document.getElementById("upgrade-banner")?.classList.contains("visible") || false`
      );
      if (banner40Shown) break;
      await wait(60);
    }
    assert.equal(banner40Shown, true, "锁卡状态下 step #40 慢轨就绪应展示 #upgrade-banner");

    forcedRunningForMainReady = true;
    let banner40DismissedSnap = null;
    for (let i = 0; i < 30; i++) {
      await evalIframe(`document.dispatchEvent(new Event("visibilitychange"));`);
      banner40DismissedSnap = await evalIframe(`({
        bannerVisible: document.getElementById("upgrade-banner")?.classList.contains("visible") || false,
        topText: document.querySelectorAll(".card-text")[0]?.textContent || "",
        statusText: document.getElementById("status-text")?.textContent || "",
      })`);
      if (
        !banner40DismissedSnap.bannerVisible &&
        banner40DismissedSnap.statusText.includes("主对话执行中")
      ) {
        break;
      }
      await wait(80);
    }
    assert.equal(
      banner40DismissedSnap.bannerVisible,
      false,
      "主对话进入 turnStatus=running 后已显示的 #upgrade-banner 必须立即收起"
    );
    assert.equal(
      banner40DismissedSnap.topText,
      FAST_40_TOP1,
      "收起横幅后不得用过期深度结果覆写卡片"
    );
    forcedRunningForMainReady = false;

    // 切换预览到另一会话 -> 禁用直发 + 常用语单击安全退化（绝不误发）
    await evalIframe(`(() => {
      const sel = document.getElementById("session-select");
      sel.value = ${JSON.stringify(FIXTURE_IDS.mainAltRunning)};
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);

    let guardSnap = null;
    for (let i = 0; i < 30; i++) {
      guardSnap = await evalIframe(`({
        sendDisabled: document.getElementById("btn-send").disabled,
        bannerVisible: document.getElementById("guard-banner").classList.contains("visible"),
        rebindVisible: document.getElementById("btn-rebind-window").classList.contains("visible"),
      })`);
      if (guardSnap.bannerVisible && guardSnap.sendDisabled) break;
      await wait(100);
    }
    assert.equal(guardSnap.sendDisabled, true);
    assert.equal(guardSnap.bannerVisible, true);
    assert.equal(guardSnap.rebindVisible, true);

    const beforeGuardKeyCount = (await evalHost("window.__e2e.sentMessages")).length;
    const cardSendBtnsHidden = await evalIframe(
      `[...document.querySelectorAll(".card-send-btn")].every(b => b.hidden === true)`
    );
    assert.equal(cardSendBtnsHidden, true, "防串台保护下每张卡片的「⚡直发」按钮必须隐藏");
    await evalIframe(`document.querySelectorAll("#keypad-grid .key-btn")[0].click();`);
    await wait(180);
    sentMsgs = await evalHost("window.__e2e.sentMessages");
    assert.equal(sentMsgs.length, beforeGuardKeyCount, "防串台保护下点击常用语绝不得误发到其他对话");
    const fallbackInput = await evalIframe(`document.getElementById("composer-input").value`);
    assert.equal(fallbackInput, "跑一下单测贴输出。", "防串台下点击常用语应退化为填入输入框");
    assert.equal(
      await evalIframe(`document.querySelectorAll(".card.active").length`),
      0,
      "防串台退化填入常用语后应清除候选卡片高亮"
    );

    const afterRebind = await evalIframe(`(() => {
      document.getElementById("btn-rebind-window").click();
      const input = document.getElementById("composer-input");
      input.value = "改绑后发送测试";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return {
        bannerVisible: document.getElementById("guard-banner").classList.contains("visible"),
        sendDisabled: document.getElementById("btn-send").disabled,
      };
    })()`);
    assert.equal(afterRebind.bannerVisible, false);
    assert.equal(afterRebind.sendDisabled, false);

    assert.equal(exceptions.length, 0, exceptions.join("\n"));
    console.log(
      `[browser-e2e] 通过（v0.6.1 离线夹具）: ${path.basename(browserPath)} | 0 异常 | 真双轨静默升级+交互锁横幅 | Alt+Shift+1 QWERTY直发 | 润色跨轮询防覆写+缓存复用 | 运行态取消慢轨与收起横幅 | 防串台安全回退正常`
    );
  } finally {
    iframeCdp?.close();
    cdp?.close();
    try {
      chrome.kill("SIGTERM");
    } catch {
      // ignore
    }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(brainDir, { recursive: true, force: true });
    await wait(200);
    try {
      fs.rmSync(tmpUserDataDir, { recursive: true, force: true });
    } catch {
      // ignore delayed browser lock release
    }
  }
});
