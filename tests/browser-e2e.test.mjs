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
    memoryStats: { total: 0, recentCount: 0, exactHits: 0, editedHits: 0, hitRatePct: 0 },
    prefs: {
      model: GEMINI_MODEL,
      thinkingLevel: DEFAULT_THINKING_LEVEL,
      lengthMode: DEFAULT_LENGTH_MODE,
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

test("6. 跨平台沙箱 iframe E2E（离线夹具）：严格 CSP 握手、默认锁定、轮询/Tab 零重建、Ctrl+Enter 直发与防串台改绑", async (t) => {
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
    quickPhrases: DEFAULT_QUICK_PHRASES.map((p) => ({ ...p })),
  };
  const mockFeedbacks = [];
  const initState = await buildFixturePollState(brainDir);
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
            state.model = mockPrefs.model;
            state.lengthMode = mockPrefs.lengthMode;
            state.prefs = mockPrefs;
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
            if (Array.isArray(args?.quickPhrases) && args.quickPhrases.length > 0) {
              mockPrefs.quickPhrases = args.quickPhrases;
            }
            result = {
              content: [{ type: "text", text: "saved" }],
              structuredContent: { kind: "prefs_saved", prefs: mockPrefs },
            };
          } else if (name === "app_record_feedback") {
            mockFeedbacks.push(args);
            const hits = mockFeedbacks.filter(
              (f) => f.outcome === "exact_hit" || f.outcome === "edited_hit"
            ).length;
            result = {
              content: [{ type: "text", text: "recorded" }],
              structuredContent: {
                kind: "feedback_recorded",
                recorded: true,
                memoryStats: {
                  total: mockFeedbacks.length,
                  recentCount: mockFeedbacks.length,
                  exactHits: mockFeedbacks.filter((f) => f.outcome === "exact_hit").length,
                  editedHits: mockFeedbacks.filter((f) => f.outcome === "edited_hit").length,
                  hitRatePct: Math.round((hits / Math.max(1, mockFeedbacks.length)) * 100),
                },
              },
            };
          } else if (name === "app_predict_next") {
            const convId = args?.conversationId;
            const draftHint = String(args?.draftHint || "").trim();
            const isDraftExpand = Boolean(draftHint);
            const draftMode =
              args?.draftMode ||
              (draftHint.length > 25 || draftHint.includes("\n") ? "polish" : isDraftExpand ? "expand" : "");
            const reqModel = args?.model || mockPrefs.model;
            if (reqModel === "gemini-4-carbon") {
              await wait(380);
            }
            const modelMeta =
              MODEL_OPTIONS.find((m) => m.id === reqModel) || { shortLabel: reqModel };
            result = {
              content: [{ type: "text", text: "predicted" }],
              structuredContent: {
                kind: "prediction_result",
                conversationId: convId || null,
                model: reqModel,
                modelLabel: modelMeta.shortLabel || reqModel,
                apiUsed: "interactions",
                thinkingLevel: args?.thinkingLevel || mockPrefs.thinkingLevel,
                effectiveThinkingLevel: args?.thinkingLevel || mockPrefs.thinkingLevel,
                lengthMode: args?.lengthMode || mockPrefs.lengthMode,
                draftMode,
                durationMs: reqModel === "gemini-4-carbon" ? 380 : 120,
                scene: draftMode === "polish" ? "draft_polish" : isDraftExpand ? "draft_expand" : "verify_or_probe",
                isDraftExpand,
                aiClosingHook: "方案已就绪，要不要直接开工？",
                basedOnStepIndex: 34,
                latestStepIndex: 34,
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
                          { kind: "rank_1", label: "★ 直接拍板", text: "按这个最小方案改，跑完贴输出。" },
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
        };
      })()`);
      if (readySnapshot.cardCount === 4 && readySnapshot.statusText.startsWith("基于 step #")) {
        break;
      }
      await wait(150);
    }

    assert.equal(readySnapshot.selectVal, FIXTURE_IDS.mainReady);
    assert.ok(readySnapshot.statusText.includes("已绑定"));
    assert.equal(readySnapshot.optionCount, 3);
    assert.equal(readySnapshot.cardCount, 4);
    assert.equal(readySnapshot.activeIdx, 0);
    assert.equal(readySnapshot.inputVal, readySnapshot.cardTexts[0]);

    // 物理防闪烁验证：跨越自动轮询 + 4 次 Tab 切换 DOM 节点不被重建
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
      `[browser-e2e] 通过（v0.5.0 离线夹具）: ${path.basename(browserPath)} | 0 异常 | 4卡弹性+零重建+⚡直发 | 详略三档+长口语润色+Alt追加 | 私有记忆反馈+竞态抢占 | 防串台安全回退正常`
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
