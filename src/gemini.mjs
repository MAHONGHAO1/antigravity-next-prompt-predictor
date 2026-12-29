import fs from "node:fs";
import http from "node:http";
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

export const GEMINI_MODEL = "gemini-4-hydrogen";
export const DEEPSEEK_DEFAULT_MODEL = "deepseek-flash";
export const DEEPSEEK_DEFAULT_BASE_URL = "https://api.deepseek.com";
export const DEFAULT_THINKING_LEVEL = "medium";

export const THINKING_LEVEL_OPTIONS = [
  { id: "minimal", label: "思考: 极简" },
  { id: "low", label: "思考: 低" },
  { id: "medium", label: "思考: 中" },
  { id: "high", label: "思考: 高" },
];

export const DEEPSEEK_MODEL_OPTIONS = [
  {
    id: "deepseek-flash",
    label: "DeepSeek Flash · 极速推荐",
    shortLabel: "DeepSeek Flash",
    api: "openai_chat",
    provider: "deepseek",
    supportsThinking: false,
  },
];

export const MODEL_OPTIONS = [
  ...DEEPSEEK_MODEL_OPTIONS,
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen · 强推理",
    shortLabel: "4 Hydrogen",
    api: "interactions",
    provider: "gemini",
    supportsThinking: true,
  },
  {
    id: "gemini-3-flash-preview",
    label: "Gemini 3 Flash · 稳快推理",
    shortLabel: "3 Flash",
    api: "generateContent",
    provider: "gemini",
    supportsThinking: true,
  },
  {
    id: "gemini-helium",
    label: "Gemini Helium · 均衡日常",
    shortLabel: "Helium",
    api: "interactions",
    provider: "gemini",
    supportsThinking: true,
  },
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon · 旗舰快思考",
    shortLabel: "4 Neon",
    api: "interactions",
    provider: "gemini",
    supportsThinking: true,
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon · 顶级深思考",
    shortLabel: "4 Carbon",
    api: "interactions",
    provider: "gemini",
    supportsThinking: true,
  },
  {
    id: "gemini-3.5-flash-lite",
    label: "Flash-Lite 3.5 · 轻量快速",
    shortLabel: "Flash-Lite 3.5",
    api: "generateContent",
    provider: "gemini",
    supportsThinking: false,
  },
  {
    id: "gemini-3.1-flash-lite-preview",
    label: "Flash-Lite 3.1 · 极速兜底",
    shortLabel: "Flash-Lite 3.1",
    api: "generateContent",
    provider: "gemini",
    supportsThinking: false,
  },
];

const THINKING_BUDGETS = {
  minimal: { maxOutputTokens: 800, primaryMs: 9_000, finalMs: 14_000 },
  low: { maxOutputTokens: 2048, primaryMs: 11_000, finalMs: 16_000 },
  medium: { maxOutputTokens: 4096, primaryMs: 16_000, finalMs: 22_000 },
  high: { maxOutputTokens: 8192, primaryMs: 26_000, finalMs: 35_000 },
};

const PROXY_CONNECT_TIMEOUT_MS = 2000;
const INTERACTIONS_API_REVISION = "2026-05-20";
const RETRYABLE_STATUS_CODES = new Set([404, 408, 429, 500, 502, 503, 504]);
const API_KEY_CACHE_TTL_MS = 30_000;

const DEFAULT_RANK_LABELS = ["首推下一步", "备选追问", "备选动作", "备选收束"];

const SCENE_ENUM = [
  "answer_choice",
  "next_unfinished_step",
  "verify_or_probe",
  "trim_or_redirect",
  "wrap_up",
  "draft_expand",
];

const CANDIDATE_JSON_SCHEMA = {
  type: "object",
  properties: {
    scene: {
      type: "string",
      enum: SCENE_ENUM,
    },
    candidates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          tag: { type: "string" },
          text: { type: "string" },
        },
        required: ["tag", "text"],
      },
    },
  },
  required: ["scene", "candidates"],
};

const VALID_THINKING_IDS = new Set(THINKING_LEVEL_OPTIONS.map((t) => t.id));

// 内存结果缓存：同一会话同一 anchorStep、画像mtime、模型与思考深度未变时不重复消耗配额
const predictionCache = new Map();
const MAX_CACHE_ENTRIES = 32;

let cachedUserApiKey = { checkedAt: 0, key: "" };
let cachedDeepSeekApiKey = { checkedAt: 0, key: "" };
let cachedWinProxy = { checkedAt: 0, proxyUrl: null };

function isPlaceholderApiKey(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return true;
  if (/^(?:sk-your-|your[_-]?api[_-]?key|<.+>|\$\{.+\}|changeme|placeholder)/i.test(s)) {
    return true;
  }
  return false;
}

export function resolveDeepSeekBaseUrl() {
  const raw = (
    process.env.DEEPSEEK_BASE_URL ||
    process.env.OPENAI_BASE_URL ||
    ""
  ).trim();
  return raw || DEEPSEEK_DEFAULT_BASE_URL;
}

export function resolveDeepSeekModel() {
  const raw = (
    process.env.DEEPSEEK_MODEL ||
    process.env.OPENAI_MODEL ||
    ""
  ).trim();
  return raw || DEEPSEEK_DEFAULT_MODEL;
}

/**
 * 从进程环境变量（含 mcp_config.json env）读取 DEEPSEEK_API_KEY；Windows 下带 30s TTL 只读查询 HKCU\Environment
 */
export function resolveDeepSeekApiKey() {
  const direct = (
    process.env.DEEPSEEK_API_KEY ||
    process.env.OPENAI_API_KEY ||
    ""
  ).trim();
  if (direct && !isPlaceholderApiKey(direct)) return direct;

  const now = Date.now();
  if (now - cachedDeepSeekApiKey.checkedAt < API_KEY_CACHE_TTL_MS) {
    return cachedDeepSeekApiKey.key;
  }

  let found = "";
  if (process.platform === "win32") {
    try {
      const stdout = execFileSync(
        "reg.exe",
        ["query", "HKCU\\Environment", "/v", "DEEPSEEK_API_KEY"],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 2500,
          stdio: ["ignore", "pipe", "ignore"],
        }
      );
      const match = stdout.match(/DEEPSEEK_API_KEY\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
      if (match && match[1] && !isPlaceholderApiKey(match[1])) {
        found = match[1].trim();
      }
    } catch {
      found = "";
    }
  }
  cachedDeepSeekApiKey = { checkedAt: now, key: found };
  return found;
}

export function resolveProviderConfig() {
  const explicit = String(process.env.PREDICTOR_PROVIDER || "")
    .trim()
    .toLowerCase();
  const hasDeepSeekHint = Boolean(
    resolveDeepSeekApiKey() ||
      (process.env.DEEPSEEK_BASE_URL || "").trim() ||
      (process.env.DEEPSEEK_MODEL || "").trim()
  );

  let provider = "gemini";
  if (explicit === "deepseek" || explicit === "openai" || explicit === "openai-compatible") {
    provider = "deepseek";
  } else if (explicit === "gemini") {
    provider = "gemini";
  } else if (hasDeepSeekHint) {
    provider = "deepseek";
  }

  return {
    provider,
    baseUrl: resolveDeepSeekBaseUrl(),
    defaultModel:
      provider === "deepseek" ? resolveDeepSeekModel() : GEMINI_MODEL,
  };
}

export function getDefaultModel() {
  return resolveProviderConfig().defaultModel;
}

export function getModelOptions() {
  const { provider, defaultModel } = resolveProviderConfig();
  const list = [];
  const seen = new Set();

  if (provider === "deepseek") {
    const customModel = defaultModel;
    if (customModel && !DEEPSEEK_MODEL_OPTIONS.some((m) => m.id === customModel)) {
      list.push({
        id: customModel,
        label: `DeepSeek · ${customModel}`,
        shortLabel: customModel,
        api: "openai_chat",
        provider: "deepseek",
        supportsThinking: /reasoner|r1/i.test(customModel),
      });
      seen.add(customModel);
    }
    for (const m of DEEPSEEK_MODEL_OPTIONS) {
      if (!seen.has(m.id)) {
        list.push(m);
        seen.add(m.id);
      }
    }
    for (const m of MODEL_OPTIONS) {
      if (!seen.has(m.id)) {
        list.push(m);
        seen.add(m.id);
      }
    }
    return list;
  }

  // Gemini 模式优先列出 Gemini，同时保留 DeepSeek 选项
  for (const m of MODEL_OPTIONS) {
    if (m.provider === "gemini" && !seen.has(m.id)) {
      list.push(m);
      seen.add(m.id);
    }
  }
  for (const m of DEEPSEEK_MODEL_OPTIONS) {
    if (!seen.has(m.id)) {
      list.push(m);
      seen.add(m.id);
    }
  }
  return list;
}

export function buildOpenAiChatEndpoint(baseUrl = DEEPSEEK_DEFAULT_BASE_URL) {
  const clean = String(baseUrl || DEEPSEEK_DEFAULT_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(clean)) {
    return clean;
  }
  return `${clean}/chat/completions`;
}

function isOpenAiCompatibleModel(modelId, provider) {
  const id = String(modelId || "").trim().toLowerCase();
  if (!id) return provider === "deepseek";
  if (id.startsWith("gemini-")) return false;
  if (id.startsWith("deepseek")) return true;
  return provider === "deepseek";
}

function normalizeThinkingLevel(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (VALID_THINKING_IDS.has(s)) return s;
  return DEFAULT_THINKING_LEVEL;
}

function getModelMeta(modelId) {
  return (
    MODEL_OPTIONS.find((m) => m.id === modelId) || {
      id: modelId,
      label: modelId,
      shortLabel: modelId,
      api: "generateContent",
      supportsThinking: false,
    }
  );
}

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
  out = out.replace(/\bsk-[0-9A-Za-z_-]{16,}/g, "[REDACTED_KEY]");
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
 * 从进程环境变量读取 GEMINI_API_KEY；Windows 下若宿主子进程快照缺失或已更新则带 30s TTL 只读查询 HKCU\Environment
 */
export function resolveGeminiApiKey() {
  const envKey = (process.env.GEMINI_API_KEY || "").trim();
  if (envKey) return envKey;

  const now = Date.now();
  if (now - cachedUserApiKey.checkedAt < API_KEY_CACHE_TTL_MS) {
    return cachedUserApiKey.key;
  }

  let found = "";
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
        found = match[1].trim();
      }
    } catch {
      found = "";
    }
  }
  cachedUserApiKey = { checkedAt: now, key: found };
  return found;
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
  { connectTimeoutMs = PROXY_CONNECT_TIMEOUT_MS, upstreamTimeoutMs = 22_000 } = {}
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
      const wrapped = err?.stage
        ? err
        : makeStagedError(err?.message || String(err), stage);
      reject(wrapped);
    };

    // 单一 timeout 监听器读取当前 stage，避免代理 CONNECT 超时闭包污染上游请求超时归因
    socket.on("timeout", () =>
      fail(
        makeStagedError(
          stage === "proxy_connect"
            ? "Proxy connect timeout"
            : "Upstream HTTPS timeout via proxy",
          stage
        )
      )
    );
    socket.setTimeout(connectTimeoutMs);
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

        stage = "upstream_request";
        socket.setTimeout(upstreamTimeoutMs);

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

function sendHttpsDirect(targetUrl, headers, bodyStr, timeoutMs = 22_000) {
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

function sendHttpDirect(targetUrl, headers, bodyStr, timeoutMs = 22_000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: targetUrl.hostname,
        port: Number(targetUrl.port || 80),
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
      reject(makeStagedError("Direct HTTP request timeout", "upstream_request"));
    });
    req.on("error", reject);
    req.write(bodyStr);
    req.end();
  });
}

async function postJsonWithProxy(
  endpoint,
  headers,
  payloadObj,
  { upstreamTimeoutMs = 22_000 } = {}
) {
  const targetUrl = new URL(endpoint);
  const bodyStr = JSON.stringify(payloadObj);

  if (targetUrl.protocol === "http:") {
    return await sendHttpDirect(targetUrl, headers, bodyStr, upstreamTimeoutMs);
  }

  const proxyUrl = resolveOutboundProxyUrl(targetUrl.hostname);
  if (proxyUrl) {
    try {
      return await sendHttpsViaConnectProxy(targetUrl, proxyUrl, headers, bodyStr, {
        connectTimeoutMs: PROXY_CONNECT_TIMEOUT_MS,
        upstreamTimeoutMs,
      });
    } catch (err) {
      if (err?.stage !== "proxy_connect") {
        throw err;
      }
    }
  }
  return await sendHttpsDirect(targetUrl, headers, bodyStr, upstreamTimeoutMs);
}

async function postGeminiJson(
  endpoint,
  apiKey,
  payloadObj,
  { upstreamTimeoutMs = 22_000, extraHeaders = {} } = {}
) {
  const headers = {
    "Content-Type": "application/json",
    "x-goog-api-key": apiKey,
    ...extraHeaders,
  };
  return await postJsonWithProxy(endpoint, headers, payloadObj, {
    upstreamTimeoutMs,
  });
}

async function postOpenAiJson(
  endpoint,
  apiKey,
  payloadObj,
  { upstreamTimeoutMs = 25_000, extraHeaders = {} } = {}
) {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    ...extraHeaders,
  };
  return await postJsonWithProxy(endpoint, headers, payloadObj, {
    upstreamTimeoutMs,
  });
}

function sanitizeCandidateLine(raw) {
  let s = String(raw ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/^\s*(?:[\d①②③④]+[.、)）]\s*|[-*•]\s*)/, "")
    .replace(/\*\*/g, "")
    .replace(/^["'“”「」]+|["'“”「」]+$/g, "")
    .trim();
  if (s.length > 240) {
    s = `${s.slice(0, 238)}…`;
  }
  return s;
}

function sanitizeTag(raw, idx) {
  const cleaned = String(raw ?? "")
    .replace(/[\r\n*#`★☆]/g, "")
    .trim();
  if (!cleaned) return DEFAULT_RANK_LABELS[idx] || `备选 ${idx + 1}`;
  return cleaned.length > 10 ? cleaned.slice(0, 10) : cleaned;
}

const LEGACY_KIND_LABELS = {
  confirm_advance: "确认 / 推进下一步",
  challenge_evidence: "挑刺 / 追问证据或边界",
  correct_scope: "纠偏 / 收束范围",
};

export function normalizeCandidates(rawParsed) {
  const list = Array.isArray(rawParsed?.candidates)
    ? rawParsed.candidates
    : Array.isArray(rawParsed)
      ? rawParsed
      : [];

  const normalized = [];
  const seenTexts = new Set();

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== "object") continue;
    const text = sanitizeCandidateLine(item.text || "");
    if (!text) continue;
    const dedupeKey = text.toLowerCase();
    if (seenTexts.has(dedupeKey)) continue;
    seenTexts.add(dedupeKey);

    const outIdx = normalized.length;
    const rawTag =
      typeof item.tag === "string" && item.tag.trim()
        ? item.tag.trim()
        : typeof item.label === "string" && item.label.trim()
          ? item.label.trim()
          : item.kind && LEGACY_KIND_LABELS[item.kind]
            ? LEGACY_KIND_LABELS[item.kind]
            : DEFAULT_RANK_LABELS[outIdx] || `备选 ${outIdx + 1}`;

    const cleanTag =
      item.kind && LEGACY_KIND_LABELS[item.kind] && !item.tag
        ? rawTag
        : sanitizeTag(rawTag, outIdx);

    const label =
      outIdx === 0 && !item.kind?.startsWith("confirm_")
        ? `★ ${cleanTag}`
        : cleanTag;

    normalized.push({
      kind: item.kind || `rank_${outIdx + 1}`,
      label,
      text,
    });
    if (normalized.length >= 4) break;
  }

  if (normalized.length < 3) {
    throw new Error(
      `模型返回的有效不重复候选句不足 3 条（实际 ${normalized.length} 条）`
    );
  }

  return normalized;
}

function stripLegacyFixedSlots(personaPrompt) {
  return String(personaPrompt ?? "")
    .replace(/##\s*每次必须输出的\s*3\s*条候选句结构[\s\S]*?(?=\n##\s|$)/g, "")
    .trim();
}

function buildAttemptCascade(requestedModel) {
  const model = String(requestedModel || "").trim() || GEMINI_MODEL;
  const g4H = {
    model: "gemini-4-hydrogen",
    api: "generateContent",
    supportsThinking: true,
  };
  const g3F = {
    model: "gemini-3-flash-preview",
    api: "generateContent",
    supportsThinking: true,
  };
  const g35FL = {
    model: "gemini-3.5-flash-lite",
    api: "generateContent",
    supportsThinking: false,
  };
  const g31FL = {
    model: "gemini-3.1-flash-lite-preview",
    api: "generateContent",
    supportsThinking: false,
  };

  let raw;
  if (model === "gemini-4-carbon") {
    raw = [
      { model: "gemini-4-carbon", api: "interactions", supportsThinking: true },
      { model: "gemini-4-neon", api: "interactions", supportsThinking: true },
      g4H,
      g3F,
      g35FL,
      g31FL,
    ];
  } else if (model === "gemini-4-neon") {
    raw = [
      { model: "gemini-4-neon", api: "interactions", supportsThinking: true },
      g4H,
      g3F,
      g35FL,
      g31FL,
    ];
  } else if (model === "gemini-helium") {
    raw = [
      { model: "gemini-helium", api: "interactions", supportsThinking: true },
      g4H,
      g3F,
      g35FL,
      g31FL,
    ];
  } else if (model === "gemini-4-hydrogen") {
    raw = [
      {
        model: "gemini-4-hydrogen",
        api: "interactions",
        supportsThinking: true,
      },
      g4H,
      g3F,
      g35FL,
      g31FL,
    ];
  } else if (model === "gemini-3-flash-preview") {
    raw = [g3F, g4H, g35FL, g31FL];
  } else if (model === "gemini-3.5-flash-lite") {
    raw = [g35FL, g31FL];
  } else if (
    model === "gemini-3.1-flash-lite-preview" ||
    model === "gemini-3.1-flash-lite"
  ) {
    raw = [
      { model, api: "generateContent", supportsThinking: false },
      g35FL,
    ];
  } else {
    const meta = getModelMeta(model);
    raw = [
      { model, api: meta.api, supportsThinking: Boolean(meta.supportsThinking) },
      g4H,
      g31FL,
    ];
  }

  const deduped = [];
  for (const item of raw) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.model === item.model && prev.api === item.api) continue;
    deduped.push(item);
  }
  return deduped;
}

function buildInteractionsRequest(attempt, { personaPrompt, userPrompt, thinkingLevel, maxOutputTokens }) {
  return {
    endpoint: "https://generativelanguage.googleapis.com/v1beta/interactions",
    extraHeaders: { "Api-Revision": INTERACTIONS_API_REVISION },
    body: {
      model: attempt.model,
      system_instruction: personaPrompt,
      input: userPrompt,
      store: false,
      generation_config: {
        thinking_level: thinkingLevel,
        max_output_tokens: maxOutputTokens,
      },
      response_format: CANDIDATE_JSON_SCHEMA,
    },
  };
}

function buildGenerateContentRequest(
  attempt,
  { personaPrompt, userPrompt, thinkingLevel, maxOutputTokens, forceRefresh }
) {
  const generationConfig = {
    maxOutputTokens,
    responseMimeType: "application/json",
    responseSchema: CANDIDATE_JSON_SCHEMA,
  };
  if (attempt.supportsThinking) {
    generationConfig.thinkingConfig = {
      thinkingLevel: thinkingLevel.toUpperCase(),
    };
  } else {
    generationConfig.temperature = forceRefresh ? 0.72 : 0.35;
  }

  return {
    endpoint: `https://generativelanguage.googleapis.com/v1beta/models/${attempt.model}:generateContent`,
    extraHeaders: {},
    body: {
      systemInstruction: {
        parts: [{ text: personaPrompt }],
      },
      contents: [
        {
          role: "user",
          parts: [{ text: userPrompt }],
        },
      ],
      generationConfig,
    },
  };
}

function extractTextFromInteractionsResponse(apiJson) {
  const steps = Array.isArray(apiJson?.steps) ? apiJson.steps : [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (step?.type !== "model_output") continue;
    const items = Array.isArray(step.content) ? step.content : [];
    const text = items
      .filter((c) => c?.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("")
      .trim();
    if (text) return text;
  }

  const outputs = Array.isArray(apiJson?.outputs) ? apiJson.outputs : [];
  for (let i = outputs.length - 1; i >= 0; i--) {
    const out = outputs[i];
    if (typeof out?.text === "string" && out.text.trim()) {
      return out.text.trim();
    }
  }

  if (typeof apiJson?.output_text === "string" && apiJson.output_text.trim()) {
    return apiJson.output_text.trim();
  }
  return "";
}

function extractTextFromGenerateContentResponse(apiJson) {
  const parts = apiJson?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => !p?.thought && typeof p?.text === "string")
    .map((p) => p.text)
    .join("")
    .trim();
}

function extractTextFromOpenAiResponse(apiJson) {
  const msg = apiJson?.choices?.[0]?.message;
  if (!msg) return "";
  if (typeof msg.content === "string" && msg.content.trim()) {
    return msg.content.trim();
  }
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((p) => typeof p?.text === "string")
      .map((p) => p.text)
      .join("")
      .trim();
  }
  return "";
}

function parseJsonModelText(rawText) {
  let cleaned = String(rawText ?? "").trim();
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }
  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    }
    throw new Error("模型输出未能解析为结构化 JSON 候选数组");
  }
}

function formatFriendlyOpenAiError(statusCode, rawBody, apiKey, model) {
  if (statusCode === 401 || statusCode === 403) {
    return `DeepSeek API Key 无效或无权限 (${statusCode})，请检查插件 mcp_config.json 中的 DEEPSEEK_API_KEY。`;
  }
  if (statusCode === 402) {
    return "DeepSeek 账户余额不足 (402)，请充值后再试。";
  }
  if (statusCode === 404) {
    return `DeepSeek 模型「${model}」或接口地址不可用 (404)，请检查 mcp_config.json 中的 DEEPSEEK_BASE_URL 与 DEEPSEEK_MODEL。`;
  }
  if (statusCode === 429) {
    return "DeepSeek 请求频率或配额超限 (429)，请稍后点「换一批」再试。";
  }
  if (statusCode === 503) {
    return "DeepSeek 服务当前繁忙 (503)，请稍后点「换一批」再试。";
  }

  let cleanMsg = "";
  try {
    const parsed = JSON.parse(rawBody);
    cleanMsg = String(parsed?.error?.message || parsed?.message || "")
      .replace(/\s+/g, " ")
      .trim();
  } catch {
    cleanMsg = String(rawBody || "")
      .replace(/\s+/g, " ")
      .trim();
  }
  cleanMsg = redactSecrets(cleanMsg, [apiKey]).slice(0, 140);
  return cleanMsg
    ? `DeepSeek 接口异常 (HTTP ${statusCode})：${cleanMsg}`
    : `DeepSeek 接口异常 (HTTP ${statusCode})，请稍后点「换一批」重试。`;
}

function formatFriendlyGeminiError(statusCode, rawBody, apiKey) {
  if (statusCode === 503) {
    return "Gemini 当前强推理模型高峰繁忙 (503)，已逐级重试备用模型仍繁忙，请稍后点「换一批」再试。";
  }
  if (statusCode === 429) {
    return "Gemini 当前账户配额或频率达上限 (429)，请在顶栏切换至 4 Hydrogen / 3 Flash，或稍后再试。";
  }
  if (statusCode === 401 || statusCode === 403) {
    return `GEMINI_API_KEY 无效或无访问权限 (${statusCode})，请检查环境变量配置。`;
  }
  if (statusCode === 404) {
    return "所选模型当前不可用 (404)，请在顶栏切换至 4 Hydrogen / 3 Flash 重试。";
  }

  let cleanMsg = "";
  try {
    const parsed = JSON.parse(rawBody);
    cleanMsg = String(parsed?.error?.message || "")
      .replace(/\s+/g, " ")
      .trim();
  } catch {
    cleanMsg = String(rawBody || "")
      .replace(/\s+/g, " ")
      .trim();
  }
  cleanMsg = redactSecrets(cleanMsg, [apiKey]).slice(0, 120);
  return cleanMsg
    ? `Gemini 接口异常 (HTTP ${statusCode})：${cleanMsg}`
    : `Gemini 接口异常 (HTTP ${statusCode})，请稍后点「换一批」重试。`;
}

/**
 * 调用选定的 Gemini 4 / 3 Flash / Flash-Lite 模型（Interactions API 优先，自动降级 generateContent 与备用强模型）
 * 生成 3~4 条按概率排序的场景自适应候选下一句（或按草稿关键词扩写）
 */
export async function predictNextSentences({
  conversationId,
  brainDir = DEFAULT_BRAIN_DIR,
  personaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  defaultPersonaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  model = "",
  thinkingLevel = DEFAULT_THINKING_LEVEL,
  draftHint = "",
  quickPhrases = [],
  forceRefresh = false,
  customTransport = null,
} = {}) {
  const providerConfig = resolveProviderConfig();
  const requestedModel =
    String(model || "").trim() || providerConfig.defaultModel;
  const useOpenAiCompatible = isOpenAiCompatibleModel(
    requestedModel,
    providerConfig.provider
  );

  const apiKey = customTransport
    ? "mock-key"
    : useOpenAiCompatible
      ? resolveDeepSeekApiKey()
      : resolveGeminiApiKey();

  if (!apiKey) {
    throw new Error(
      useOpenAiCompatible
        ? "未检测到 DEEPSEEK_API_KEY，请在插件目录 ~/.gemini/config/plugins/next-prompt-predictor/mcp_config.json 的 env 中填写 DEEPSEEK_API_KEY（或配置系统环境变量）后重启/刷新插件。"
        : "未检测到环境变量 GEMINI_API_KEY，请先在系统用户环境变量中配置后再试。"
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
  personaPrompt = stripLegacyFixedSlots(personaPrompt);

  const normalizedThinkingLevel = normalizeThinkingLevel(thinkingLevel);
  const budget = THINKING_BUDGETS[normalizedThinkingLevel] || THINKING_BUDGETS.medium;
  const trimmedDraft = String(draftHint || "").trim().slice(0, 240);

  const extracted = extractRecentDialogueTurns(transcriptPath, {
    maxTurns: MAX_TURNS,
    maxCharsPerMessage: MAX_CHARS_PER_MESSAGE,
  });

  if (extracted.turns.length === 0) {
    throw new Error("当前会话暂无可提取的用户与 AI 纯文本对话记录。");
  }

  const summary = inspectTranscriptSummary(transcriptPath);
  const anchorStep = Math.max(
    extracted.lastAssistantStepIndex ?? -1,
    extracted.lastUserStepIndex ?? -1,
    0
  );
  const cacheKey = `${conversationId}:${anchorStep}:${Math.trunc(personaMtimeMs)}:${requestedModel}:${normalizedThinkingLevel}`;

  if (!forceRefresh && !trimmedDraft && predictionCache.has(cacheKey)) {
    return {
      ...predictionCache.get(cacheKey),
      fromCache: true,
    };
  }

  const contextBlock = buildDialogueContextBlock(extracted.turns);
  const initialGoal = String(extracted.initialUserGoal || "").trim();
  const latestUserText =
    extracted.turns[extracted.turns.length - 1]?.userText || "";
  const showInitialGoal =
    Boolean(initialGoal) && initialGoal !== latestUserText;

  const styleSamples = Array.isArray(extracted.userStyleSamples)
    ? extracted.userStyleSamples
    : [];

  const sections = [];
  if (showInitialGoal) {
    sections.push(`<initial_goal>\n${initialGoal}\n</initial_goal>`);
  }
  if (styleSamples.length > 0) {
    sections.push(
      `<user_real_style_samples>\n` +
        styleSamples.map((s) => `- ${s}`).join("\n") +
        `\n</user_real_style_samples>`
    );
  }
  sections.push(
    `<recent_dialogue count="${extracted.turns.length}">\n${contextBlock}\n</recent_dialogue>`
  );

  if (Array.isArray(quickPhrases) && quickPhrases.length > 0) {
    const phraseSummary = quickPhrases
      .map((p) => (p?.label ? `${p.label}（${p.text || p.label}）` : ""))
      .filter(Boolean)
      .join(" / ");
    if (phraseSummary) {
      sections.push(
        `<quick_keypad_phrases>\n${phraseSummary}\n</quick_keypad_phrases>`
      );
    }
  }

  const thinkingFocus =
    `<thinking_focus>\n` +
    `输出前先快速完成三步推理（不要把推理写进 JSON）：\n` +
    `1) 对照 <initial_goal> 和最后一轮 AI 回复，找出还没做完、没实测验证、只口头声称、边界易漏或留有选择悬念的具体缺口。\n` +
    `2) 以提示词工程专家视角构思最省返工的下一句：融合【具体对象/动作】+【负向边界（不动什么/不加什么）】+【验收标准或输出格式】+【必要时先只读查证再动手】。\n` +
    `3) 严格控制长度（中文 18～55 字且硬上限 60 字；英文 10～32 词且硬上限 35 词），按发生概率倒排 4 条角度错开的高杠杆指令，绝不重复底部常用语。\n` +
    `</thinking_focus>`;

  let taskDirective;
  if (trimmedDraft) {
    sections.push(`<draft_hint>\n${trimmedDraft}\n</draft_hint>`);
    taskDirective =
      `${thinkingFocus}\n\n` +
      `【草稿扩写模式】：我正在输入框写了半截关键词或草稿 <draft_hint>。\n` +
      `请以提示词工程专家水准结合 <recent_dialogue> 上下文，把 <draft_hint> 扩写成 **4 条**一轮能到位、可以直接发送的精准指令（第 1 条最贴合原意并补齐边界与验收；第 2–4 条分别覆盖先查证/压测边界/指定输出格式）。\n` +
      `长度硬限制：中文 **18～55 字（硬上限 60 字）**，英文 **10～32 词（硬上限 35 词）**；scene 固定输出 "draft_expand"；每条 tag 用 2–6 个中文字标注角度。`;
  } else {
    const refreshDirective = forceRefresh
      ? `\n（主动点击了「换一批」序号 ${Date.now() % 10000}：请换一组更犀利、切入点不同的专家级指令，避免重复常规套话。）`
      : "";
    taskDirective =
      `${thinkingFocus}\n\n` +
      `请站在**提示词工程专家**角度，紧扣最后一轮对话，替我写出此刻**最省返工、一轮能到位的 4 句高质量指令**，按实用概率从高到低排序（第 1 条标最稳妥的首推方案）。\n` +
      `规则：\n` +
      `1. 先判断 scene（五选一）：answer_choice（AI 刚提了选项或提问，直接点名具体方案名与约束，绝不说“选1/方案A”）、next_unfinished_step（<initial_goal> 或刚才请求还有未做完的步骤）、verify_or_probe（刚改完代码或给了结论，需要跑验证或追问未经证实的假设）、trim_or_redirect（方案过度设计或答偏了）、wrap_up（已验证收尾，提交或推进下一步）。\n` +
      `2. 每条尽量自然融合提示词四要素：锁死具体文件/函数/命令/方案名 + 负向边界（如不动无关文件/不改接口/不新增依赖）+ 验收标准或输出格式（如贴通过日志/列3行对比表）+ 高风险时先只读查证再动手。\n` +
      `3. 严禁重复 <quick_keypad_phrases> 里已经放在底部键盘上的泛泛万金油（如单写“继续”“review一下”）。\n` +
      `4. 严禁 AI 腔、礼貌客套（“好的谢谢/辛苦了”）、无意义夸奖、# Role/# Constraints 八股标签、编号/加粗/换行；**中文 18～55 字（硬上限 60 字），英文 10～32 词（硬上限 35 词）**，单段纯文本直白发出。\n` +
      `5. <user_real_style_samples> 只借鉴用户的直白语气、语言（中文出中文，英文出英文）和去客套风格，不要照搬过短的随手简写，信息密度保持提示词专家水准。\n` +
      `6. 每条附一个 2–6 字短 tag（例如："精准推进""先查根因""边界兜底""对比表""核对提交"），4 条角度要明显错开。` +
      refreshDirective;
  }

  const userPrompt = `${sections.join("\n\n")}\n\n${taskDirective}`;

  if (useOpenAiCompatible) {
    const endpoint = buildOpenAiChatEndpoint(providerConfig.baseUrl);
    const jsonContract =
      `\n\n【严格输出格式】仅输出一个合法 JSON 对象（禁止输出 Markdown 代码块或任何额外解释文字），结构必须为：\n` +
      `{"scene":"${SCENE_ENUM.join("|")}","candidates":[{"tag":"2-6字短标签","text":"候选下一句正文"}]}\n` +
      `其中 candidates 必须包含 3 到 4 条不重复的候选句。`;
    const systemContent = `${personaPrompt}${jsonContract}`;
    const isReasoner = /reasoner|r1/i.test(requestedModel);
    const isDeepSeekModel = /^deepseek/i.test(requestedModel);
    const openAiMaxTokensByLevel = {
      minimal: 1024,
      low: 4096,
      medium: 6144,
      high: 8192,
    };
    const baseMaxTokens =
      openAiMaxTokensByLevel[normalizedThinkingLevel] || 6144;

    const buildOpenAiBody = ({
      includeResponseFormat = true,
      disableThinking = false,
      maxTokens = baseMaxTokens,
    } = {}) => {
      const payload = {
        model: requestedModel,
        messages: [
          { role: "system", content: systemContent },
          { role: "user", content: userPrompt },
        ],
        max_tokens: maxTokens,
        stream: false,
      };
      if (!isReasoner) {
        payload.temperature = forceRefresh ? 0.72 : 0.35;
      }
      if (includeResponseFormat && !isReasoner) {
        payload.response_format = { type: "json_object" };
      }
      if (disableThinking && isDeepSeekModel && !isReasoner) {
        payload.thinking = { type: "disabled" };
      }
      return payload;
    };

    const initialDisableThinking =
      normalizedThinkingLevel === "minimal" && isDeepSeekModel && !isReasoner;
    const attempts = [
      {
        includeResponseFormat: !isReasoner,
        disableThinking: initialDisableThinking,
        maxTokens: baseMaxTokens,
      },
    ];
    if (initialDisableThinking) {
      attempts.push({
        includeResponseFormat: !isReasoner,
        disableThinking: false,
        maxTokens: Math.max(baseMaxTokens, 4096),
      });
    }
    if (!isReasoner) {
      attempts.push({
        includeResponseFormat: false,
        disableThinking: false,
        maxTokens: Math.max(baseMaxTokens, 4096),
      });
    }

    let httpRes = null;
    let lastError = null;
    let apiJson = null;
    let modelText = "";
    let retriedForEmptyContent = false;

    for (let i = 0; i < attempts.length; i++) {
      const spec = attempts[i];
      const payload = buildOpenAiBody(spec);
      try {
        const res = customTransport
          ? await customTransport(endpoint, payload, requestedModel, {
              api: "openai_chat",
              provider: "deepseek",
              headers: {},
              thinkingLevel: normalizedThinkingLevel,
            })
          : await postOpenAiJson(endpoint, apiKey, payload, {
              upstreamTimeoutMs: budget.finalMs,
            });
        httpRes = res;
        lastError = null;

        if (res.statusCode === 200) {
          try {
            apiJson = JSON.parse(res.body);
          } catch {
            throw new Error("DeepSeek 接口响应不是合法 JSON");
          }
          modelText = extractTextFromOpenAiResponse(apiJson);
          if (modelText) break;

          // 思考模型耗尽 max_tokens（content 为空且 finish_reason=length）时自动重试一次（关闭思考或放大 max_tokens）
          const finishReason = apiJson?.choices?.[0]?.finish_reason || "";
          if (!retriedForEmptyContent) {
            retriedForEmptyContent = true;
            const retrySpec =
              isDeepSeekModel && !isReasoner && !spec.disableThinking
                ? {
                    includeResponseFormat: spec.includeResponseFormat,
                    disableThinking: true,
                    maxTokens: Math.max(spec.maxTokens, 2048),
                  }
                : {
                    includeResponseFormat: spec.includeResponseFormat,
                    disableThinking: false,
                    maxTokens: Math.min(Math.max(spec.maxTokens * 2, 4096), 8192),
                  };
            attempts.splice(i + 1, 0, retrySpec);
            continue;
          }
          void finishReason;
          break;
        }

        if (res.statusCode === 400 && i < attempts.length - 1) {
          continue;
        }
        break;
      } catch (err) {
        if (err?.message === "DeepSeek 接口响应不是合法 JSON") {
          throw err;
        }
        lastError = err;
        httpRes = null;
        break;
      }
    }

    if (lastError) {
      throw new Error(
        `调用 DeepSeek 接口网络异常：${redactSecrets(lastError?.message || lastError, [apiKey])}`
      );
    }

    if (!httpRes || httpRes.statusCode !== 200) {
      throw new Error(
        formatFriendlyOpenAiError(
          httpRes?.statusCode || 0,
          httpRes?.body || "",
          apiKey,
          requestedModel
        )
      );
    }

    if (!modelText) {
      const finishReason = apiJson?.choices?.[0]?.finish_reason || "unknown";
      const reasoningTokens =
        apiJson?.usage?.completion_tokens_details?.reasoning_tokens;
      if (finishReason === "length") {
        const detail =
          typeof reasoningTokens === "number"
            ? `finish_reason=length, reasoning_tokens=${reasoningTokens}`
            : "finish_reason=length";
        throw new Error(
          `DeepSeek 思考过程耗尽了输出 token 上限（${detail}），未输出最终 JSON；请点「换一批」或将思考深度切换为「极简」。`
        );
      }
      throw new Error(
        `DeepSeek 未返回候选文本（finish_reason=${finishReason}），请检查模型配置或稍后重试`
      );
    }

    const parsedOutput = parseJsonModelText(modelText);
    const candidates = normalizeCandidates(parsedOutput);
    const scene =
      typeof parsedOutput?.scene === "string" && SCENE_ENUM.includes(parsedOutput.scene)
        ? parsedOutput.scene
        : trimmedDraft
          ? "draft_expand"
          : "next_unfinished_step";

    const modelMeta = getModelMeta(requestedModel);
    const result = {
      conversationId,
      requestedModel,
      model: requestedModel,
      modelLabel: modelMeta.shortLabel || requestedModel,
      apiUsed: "openai_chat",
      provider: "deepseek",
      thinkingLevel: normalizedThinkingLevel,
      fallbackUsed: false,
      fallbackReason: "",
      scene,
      isDraftExpand: Boolean(trimmedDraft),
      basedOnStepIndex: anchorStep,
      latestStepIndex: summary?.latestStepIndex ?? anchorStep,
      turnCountUsed: extracted.turns.length,
      candidates,
      generatedAt: new Date().toISOString(),
      fromCache: false,
    };

    if (!trimmedDraft) {
      if (predictionCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = predictionCache.keys().next().value;
        if (oldestKey) predictionCache.delete(oldestKey);
      }
      predictionCache.set(cacheKey, result);
    }

    return result;
  }

  const cascade = buildAttemptCascade(requestedModel);
  let usedAttempt = cascade[0];
  let firstFailReason = "";
  let httpRes = null;
  let lastError = null;

  for (let i = 0; i < cascade.length; i++) {
    const attempt = cascade[i];
    const hasMore = i < cascade.length - 1;
    const attemptTimeoutMs = hasMore ? budget.primaryMs : budget.finalMs;

    const reqSpec =
      attempt.api === "interactions"
        ? buildInteractionsRequest(attempt, {
            personaPrompt,
            userPrompt,
            thinkingLevel: normalizedThinkingLevel,
            maxOutputTokens: budget.maxOutputTokens,
          })
        : buildGenerateContentRequest(attempt, {
            personaPrompt,
            userPrompt,
            thinkingLevel: normalizedThinkingLevel,
            maxOutputTokens: budget.maxOutputTokens,
            forceRefresh,
          });

    usedAttempt = attempt;

    try {
      const res = customTransport
        ? await customTransport(reqSpec.endpoint, reqSpec.body, attempt.model, {
            api: attempt.api,
            headers: reqSpec.extraHeaders,
            thinkingLevel: normalizedThinkingLevel,
          })
        : await postGeminiJson(reqSpec.endpoint, apiKey, reqSpec.body, {
            upstreamTimeoutMs: attemptTimeoutMs,
            extraHeaders: reqSpec.extraHeaders,
          });
      httpRes = res;
      lastError = null;

      if (res.statusCode === 200) {
        break;
      }

      const canFallbackOn400 =
        res.statusCode === 400 &&
        attempt.api === "interactions" &&
        hasMore &&
        cascade[i + 1].api === "generateContent";

      if (hasMore && (RETRYABLE_STATUS_CODES.has(res.statusCode) || canFallbackOn400)) {
        if (!firstFailReason) firstFailReason = `HTTP ${res.statusCode}`;
        continue;
      }
      break;
    } catch (err) {
      lastError = err;
      httpRes = null;
      if (hasMore && err?.stage === "upstream_request") {
        if (!firstFailReason) firstFailReason = "响应超时";
        continue;
      }
      break;
    }
  }

  if (lastError) {
    throw new Error(
      `调用 Gemini 接口网络异常：${redactSecrets(lastError?.message || lastError, [apiKey])}`
    );
  }

  if (!httpRes || httpRes.statusCode !== 200) {
    throw new Error(
      formatFriendlyGeminiError(
        httpRes?.statusCode || 0,
        httpRes?.body || "",
        apiKey
      )
    );
  }

  let apiJson;
  try {
    apiJson = JSON.parse(httpRes.body);
  } catch {
    throw new Error("Gemini 接口响应不是合法 JSON");
  }

  const modelText =
    usedAttempt.api === "interactions"
      ? extractTextFromInteractionsResponse(apiJson)
      : extractTextFromGenerateContentResponse(apiJson);

  if (!modelText) {
    throw new Error("Gemini 未返回候选文本（可能思考耗尽额度或被安全策略过滤）");
  }

  let parsedOutput;
  try {
    parsedOutput = JSON.parse(modelText);
  } catch {
    throw new Error("模型输出未能解析为结构化 JSON 候选数组");
  }

  const candidates = normalizeCandidates(parsedOutput);
  const scene =
    typeof parsedOutput?.scene === "string" && SCENE_ENUM.includes(parsedOutput.scene)
      ? parsedOutput.scene
      : trimmedDraft
        ? "draft_expand"
        : "next_unfinished_step";

  const usedModel = usedAttempt.model;
  const fallbackUsed = usedModel !== requestedModel;
  const modelMeta = getModelMeta(usedModel);

  const result = {
    conversationId,
    requestedModel,
    model: usedModel,
    modelLabel: modelMeta.shortLabel || usedModel,
    apiUsed: usedAttempt.api,
    thinkingLevel: normalizedThinkingLevel,
    fallbackUsed,
    fallbackReason: fallbackUsed ? firstFailReason : "",
    scene,
    isDraftExpand: Boolean(trimmedDraft),
    basedOnStepIndex: anchorStep,
    latestStepIndex: summary?.latestStepIndex ?? anchorStep,
    turnCountUsed: extracted.turns.length,
    candidates,
    generatedAt: new Date().toISOString(),
    fromCache: false,
  };

  if (!trimmedDraft) {
    if (predictionCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = predictionCache.keys().next().value;
      if (oldestKey) predictionCache.delete(oldestKey);
    }
    predictionCache.set(cacheKey, result);
  }

  return result;
}
