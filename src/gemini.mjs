import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import { DEFAULT_BRAIN_DIR, getTranscriptPath } from "./conversations.mjs";
import {
  DEFAULT_TEMPLATE_PERSONA_PATH,
  ensurePersonaFile,
} from "./persona.mjs";
import {
  MAX_CHARS_PER_MESSAGE,
  MAX_TURNS,
  buildDialogueContextBlock,
  extractRecentDialogueTurns,
  inspectTranscriptSummary,
} from "./transcript.mjs";

export const GEMINI_MODEL = "gemini-3.1-flash-lite-preview";

const PROXY_CONNECT_TIMEOUT_MS = 2000;
const UPSTREAM_REQUEST_TIMEOUT_MS = 16_000;

const SLOT_SPECS = [
  { kind: "confirm_advance", label: "确认 / 推进下一步" },
  { kind: "challenge_evidence", label: "挑刺 / 追问证据或边界" },
  { kind: "correct_scope", label: "纠偏 / 收束范围" },
];

// 内存结果缓存：同一会话同一 anchorStep 且画像文件未改动时不重复消耗配额
const predictionCache = new Map();
const MAX_CACHE_ENTRIES = 32;

let cachedUserApiKey = null;
let cachedWinProxy = { checkedAt: 0, proxyUrl: null };

/**
 * 脱敏所有日志与错误文本，严禁任何 API Key、CSRF Token 或代理凭证出现在返回或日志中
 */
export function redactSecrets(input, extraSecrets = []) {
  let out = String(input ?? "");
  for (const s of extraSecrets) {
    if (typeof s === "string" && s.trim().length >= 6) {
      out = out.split(s.trim()).join("[REDACTED]");
    }
  }
  out = out.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_KEY]");
  out = out.replace(/AQ\.[0-9A-Za-z_.-]{16,}/g, "[REDACTED_KEY]");
  out = out.replace(/([?&]key=)[^&\s"']+/gi, "$1[REDACTED]");
  out = out.replace(
    /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
    "$1[REDACTED]@"
  );
  out = out.replace(
    /(proxy-authorization|authorization|x-goog-api-key|x-antigravity-csrf-token|x-codeium-csrf-token)\s*[:=]\s*(?:Basic\s+|Bearer\s+)?[^\s,"']+/gi,
    "$1: [REDACTED]"
  );
  return out;
}

/**
 * 从进程环境变量读取 GEMINI_API_KEY；Windows 下若宿主子进程快照缺失则只读回退 HKCU\Environment
 * stdin 必须设为 ignore，避免 Windows MCP stdio 同步管道死锁
 */
export function resolveGeminiApiKey() {
  const envKey = (process.env.GEMINI_API_KEY || "").trim();
  if (envKey) return envKey;
  if (cachedUserApiKey) return cachedUserApiKey;

  if (process.platform === "win32") {
    try {
      const stdout = execFileSync(
        "reg.exe",
        ["query", "HKCU\\Environment", "/v", "GEMINI_API_KEY"],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 2500,
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      const match = stdout.match(/GEMINI_API_KEY\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
      if (match && match[1]) {
        cachedUserApiKey = match[1].trim();
        return cachedUserApiKey;
      }
    } catch {
      // 忽略注册表无该键的情况
    }
  }
  return "";
}

function isHostBypassedByNoProxy(targetHostname, noProxyRaw) {
  if (!noProxyRaw || !targetHostname) return false;
  const host = String(targetHostname).toLowerCase().trim();
  const entries = String(noProxyRaw)
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

  for (const rawEntry of entries) {
    if (rawEntry === "*") return true;
    const entryHost = rawEntry.replace(/:\d+$/, "");
    if (!entryHost) continue;
    const normalized = entryHost.startsWith(".") ? entryHost.slice(1) : entryHost;
    if (host === normalized || host.endsWith(`.${normalized}`)) {
      return true;
    }
  }
  return false;
}

/**
 * 检测本机出站代理：先检查 NO_PROXY，再优先 HTTPS_PROXY/HTTP_PROXY，Windows 下回退 WinINET 系统代理
 */
export function resolveOutboundProxyUrl(
  targetHostname = "generativelanguage.googleapis.com"
) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || "";
  if (isHostBypassedByNoProxy(targetHostname, noProxy)) {
    return null;
  }

  const envProxy = (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy ||
    ""
  ).trim();
  if (envProxy) {
    return /^https?:\/\//i.test(envProxy) ? envProxy : `http://${envProxy}`;
  }

  if (process.platform !== "win32") return null;

  const now = Date.now();
  if (now - cachedWinProxy.checkedAt < 30_000) {
    return cachedWinProxy.proxyUrl;
  }

  let proxyUrl = null;
  try {
    const stdout = execFileSync(
      "reg.exe",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    const enableMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
    const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    const enabled = enableMatch ? parseInt(enableMatch[1], 16) === 1 : false;
    if (enabled && serverMatch && serverMatch[1]) {
      let raw = serverMatch[1].trim();
      if (raw.includes("=")) {
        const parts = Object.fromEntries(
          raw.split(";").map((kv) => kv.split("=").map((x) => x.trim()))
        );
        raw = parts.https || parts.http || "";
      }
      if (raw) {
        proxyUrl = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
      }
    }
  } catch {
    proxyUrl = null;
  }

  cachedWinProxy = { checkedAt: now, proxyUrl };
  return proxyUrl;
}

function makeStagedError(message, stage) {
  const err = new Error(message);
  err.stage = stage;
  return err;
}

function sendHttpsViaConnectProxy(
  targetUrl,
  proxyUrl,
  headers,
  bodyStr,
  {
    connectTimeoutMs = PROXY_CONNECT_TIMEOUT_MS,
    upstreamTimeoutMs = UPSTREAM_REQUEST_TIMEOUT_MS,
  } = {}
) {
  return new Promise((resolve, reject) => {
    const proxy = new URL(proxyUrl);
    const proxyHost = proxy.hostname || "127.0.0.1";
    const proxyPort = Number(proxy.port || 7897);
    const targetPort = Number(targetUrl.port || 443);

    let stage = "proxy_connect";
    let settled = false;
    const socket = net.connect(proxyPort, proxyHost);

    const fail = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      const wrapped = err?.stage ? err : makeStagedError(err?.message || String(err), stage);
      reject(wrapped);
    };

    // 阶段 1：代理 TCP 连接与 CONNECT 200 握手（2 秒快退）
    socket.setTimeout(connectTimeoutMs, () =>
      fail(makeStagedError("Proxy connect timeout", "proxy_connect"))
    );
    socket.on("error", (err) => fail(makeStagedError(err.message, stage)));

    socket.once("connect", () => {
      let authHeader = "";
      if (proxy.username || proxy.password) {
        const user = decodeURIComponent(proxy.username || "");
        const pass = decodeURIComponent(proxy.password || "");
        const token = Buffer.from(`${user}:${pass}`, "utf8").toString("base64");
        authHeader = `Proxy-Authorization: Basic ${token}\r\n`;
      }

      const connectReq =
        `CONNECT ${targetUrl.hostname}:${targetPort} HTTP/1.1\r\n` +
        `Host: ${targetUrl.hostname}:${targetPort}\r\n` +
        authHeader +
        `Proxy-Connection: Keep-Alive\r\n\r\n`;
      socket.write(connectReq);

      let headerBuf = "";
      const onData = (chunk) => {
        headerBuf += chunk.toString("latin1");
        const endIdx = headerBuf.indexOf("\r\n\r\n");
        if (endIdx === -1) return;
        socket.removeListener("data", onData);

        const statusLine = headerBuf.slice(0, headerBuf.indexOf("\r\n"));
        if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
          fail(
            makeStagedError(`Proxy CONNECT failed: ${statusLine}`, "proxy_connect")
          );
          return;
        }

        // 阶段 2：隧道已建通，进入上游 TLS + Gemini 生成响应计时（失败不二次直连干等）
        stage = "upstream_request";
        socket.setTimeout(upstreamTimeoutMs, () =>
          fail(makeStagedError("Upstream HTTPS timeout via proxy", "upstream_request"))
        );

        const tlsSocket = tls.connect({
          socket,
          servername: targetUrl.hostname,
        });

        const req = https.request(
          {
            hostname: targetUrl.hostname,
            port: targetPort,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: "POST",
            headers: {
              ...headers,
              "Content-Length": Buffer.byteLength(bodyStr),
            },
            createConnection: () => tlsSocket,
            timeout: upstreamTimeoutMs,
          },
          (res) => {
            const chunks = [];
            res.on("data", (d) => chunks.push(d));
            res.on("end", () => {
              if (settled) return;
              settled = true;
              resolve({
                statusCode: res.statusCode || 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          }
        );

        req.on("timeout", () => {
          req.destroy();
          fail(
            makeStagedError("HTTPS request timeout via proxy", "upstream_request")
          );
        });
        req.on("error", (err) =>
          fail(makeStagedError(err.message, "upstream_request"))
        );
        req.write(bodyStr);
        req.end();
      };

      socket.on("data", onData);
    });
  });
}

function sendHttpsDirect(
  targetUrl,
  headers,
  bodyStr,
  timeoutMs = UPSTREAM_REQUEST_TIMEOUT_MS
) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: targetUrl.hostname,
        port: Number(targetUrl.port || 443),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: "POST",
        headers: {
          ...headers,
          "Content-Length": Buffer.byteLength(bodyStr),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode || 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      reject(makeStagedError("Direct HTTPS request timeout", "upstream_request"));
    });
    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

async function postGeminiJson(endpoint, apiKey, payloadObj) {
  const targetUrl = new URL(endpoint);
  const bodyStr = JSON.stringify(payloadObj);
  const headers = {
    "Content-Type": "application/json",
    "x-goog-api-key": apiKey,
  };

  const proxyUrl = resolveOutboundProxyUrl(targetUrl.hostname);
  if (proxyUrl) {
    try {
      return await sendHttpsViaConnectProxy(targetUrl, proxyUrl, headers, bodyStr);
    } catch (err) {
      // 仅在代理连接/CONNECT 握手阶段失败时回退直连；上游请求超时直接抛出避免双倍干等
      if (err?.stage !== "proxy_connect") {
        throw err;
      }
    }
  }
  return await sendHttpsDirect(targetUrl, headers, bodyStr);
}

function sanitizeCandidateLine(raw) {
  let s = String(raw ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/^\s*(?:[\d①②③]+[.、)）]\s*|[-*•]\s*)/, "")
    .replace(/\*\*/g, "")
    .replace(/^["'“”「」]+|["'“”「」]+$/g, "")
    .trim();
  if (s.length > 120) {
    s = `${s.slice(0, 118)}…`;
  }
  return s;
}

export function normalizeCandidates(rawParsed) {
  const list = Array.isArray(rawParsed?.candidates)
    ? rawParsed.candidates
    : Array.isArray(rawParsed)
      ? rawParsed
      : [];

  return SLOT_SPECS.map((slot, idx) => {
    const matched =
      list.find((item) => item && item.kind === slot.kind) || list[idx] || {};
    const text = sanitizeCandidateLine(matched.text || "");
    if (!text) {
      throw new Error(`模型返回的第 ${idx + 1} 条候选句为空`);
    }
    return {
      kind: slot.kind,
      label: slot.label,
      text,
    };
  });
}

/**
 * 调用 gemini-3.1-flash-lite-preview (v1beta) 生成 3 条候选下一句
 */
export async function predictNextSentences({
  conversationId,
  brainDir = DEFAULT_BRAIN_DIR,
  personaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  defaultPersonaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  forceRefresh = false,
  customTransport = null,
} = {}) {
  const apiKey = customTransport ? "mock-key" : resolveGeminiApiKey();
  if (!apiKey) {
    throw new Error(
      "未检测到环境变量 GEMINI_API_KEY，请先在系统用户环境变量中配置后再试。"
    );
  }

  const transcriptPath = getTranscriptPath(conversationId, brainDir);
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    throw new Error(`未找到目标会话的本地记录 (${conversationId})`);
  }

  const resolvedPersonaPath = ensurePersonaFile(personaPath, defaultPersonaPath);
  let personaPrompt = "";
  let personaMtimeMs = 0;
  try {
    const pStat = fs.statSync(resolvedPersonaPath);
    personaMtimeMs = pStat.mtimeMs;
    personaPrompt = fs.readFileSync(resolvedPersonaPath, "utf8").trim();
  } catch {
    throw new Error(`无法读取个人沟通画像文件: ${resolvedPersonaPath}`);
  }

  const extracted = extractRecentDialogueTurns(transcriptPath, {
    maxTurns: MAX_TURNS,
    maxCharsPerMessage: MAX_CHARS_PER_MESSAGE,
  });

  if (extracted.turns.length === 0) {
    throw new Error("当前会话暂无可提取的用户与 AI 纯文本对话记录。");
  }

  const summary = inspectTranscriptSummary(transcriptPath);
  // 同时纳入 lastAssistantStepIndex 与 lastUserStepIndex，避免半轮未回复场景与上一轮缓存碰撞
  const anchorStep = Math.max(
    extracted.lastAssistantStepIndex ?? -1,
    extracted.lastUserStepIndex ?? -1,
    0
  );
  const cacheKey = `${conversationId}:${anchorStep}:${Math.trunc(personaMtimeMs)}`;

  if (!forceRefresh && predictionCache.has(cacheKey)) {
    return {
      ...predictionCache.get(cacheKey),
      fromCache: true,
    };
  }

  const contextBlock = buildDialogueContextBlock(extracted.turns);
  const refreshDirective = forceRefresh
    ? `\n\n【换一批要求】：这是我主动点击「换一批」（刷新序号 ${Date.now() % 10000}），请保持 3 个固定槽位不变，但换一组切入点更犀利、措辞不同于常规套话的真人短句。`
    : "";

  const userPrompt =
    `下面是最近 ${extracted.turns.length} 轮「我（用户）与 AI 助手」的纯文本对话摘录（已剔除所有工具调用与系统日志）：\n\n` +
    `${contextBlock}\n\n` +
    `请紧扣最后一轮对话的具体上下文，严格站在「我（用户）」的口吻预测我接下来最想发给 AI 助手的 3 句话，分别对应：\n` +
    `1. confirm_advance（确认 / 推进下一步）\n` +
    `2. challenge_evidence（挑刺 / 追问证据或边界）\n` +
    `3. correct_scope（纠偏 / 收束范围）` +
    refreshDirective;

  const requestBody = {
    systemInstruction: {
      parts: [{ text: personaPrompt }],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: userPrompt }],
      },
    ],
    generationConfig: {
      temperature: forceRefresh ? 0.75 : 0.45,
      maxOutputTokens: 512,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          candidates: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                kind: {
                  type: "STRING",
                  enum: [
                    "confirm_advance",
                    "challenge_evidence",
                    "correct_scope",
                  ],
                },
                text: {
                  type: "STRING",
                },
              },
              required: ["kind", "text"],
            },
          },
        },
        required: ["candidates"],
      },
    },
  };

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

  let httpRes;
  try {
    httpRes = customTransport
      ? await customTransport(endpoint, requestBody)
      : await postGeminiJson(endpoint, apiKey, requestBody);
  } catch (err) {
    throw new Error(
      `调用 Gemini 接口网络异常：${redactSecrets(err?.message || err, [apiKey])}`
    );
  }

  if (httpRes.statusCode !== 200) {
    const safeBody = redactSecrets(httpRes.body.slice(0, 360), [apiKey]);
    throw new Error(
      `Gemini 接口返回 HTTP ${httpRes.statusCode}：${safeBody}`
    );
  }

  let apiJson;
  try {
    apiJson = JSON.parse(httpRes.body);
  } catch {
    throw new Error("Gemini 接口响应不是合法 JSON");
  }

  const modelText =
    apiJson?.candidates?.[0]?.content?.parts
      ?.map((p) => p?.text || "")
      .join("") || "";

  if (!modelText) {
    throw new Error("Gemini 未返回候选文本（可能被安全策略过滤或空响应）");
  }

  let parsedOutput;
  try {
    parsedOutput = JSON.parse(modelText);
  } catch {
    throw new Error("模型输出未能解析为结构化 JSON 候选数组");
  }

  const candidates = normalizeCandidates(parsedOutput);

  const result = {
    conversationId,
    model: GEMINI_MODEL,
    basedOnStepIndex: anchorStep,
    latestStepIndex: summary?.latestStepIndex ?? anchorStep,
    turnCountUsed: extracted.turns.length,
    candidates,
    generatedAt: new Date().toISOString(),
    fromCache: false,
  };

  if (predictionCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = predictionCache.keys().next().value;
    if (oldestKey) predictionCache.delete(oldestKey);
  }
  predictionCache.set(cacheKey, result);

  return result;
}
