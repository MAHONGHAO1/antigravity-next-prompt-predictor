import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import { DEFAULT_BRAIN_DIR, getTranscriptPath } from "./conversations.mjs";
import {
  DEFAULT_TEMPLATE_PERSONA_PATH,
  buildPersonaContextForDistill,
  ensurePersonaFile,
  filterNovelPersonaRules,
} from "./persona.mjs";
import {
  buildDomainOverlayBlock,
  buildLocalOpenLoopRadar,
  detectDialogueDomains,
  formatDomainLabels,
  formatWorkspaceGitLine,
  inspectWorkspaceGitState,
  mergeOpenLoopRadar,
} from "./context-intel.mjs";
import {
  classifyOutcomeAgainstCandidates,
  computeMemoryStats,
  getStyleMemoryMtimeMs,
  isGoodMemoryReply,
  normalizeMemoryReplyText,
  recordStyleMemory,
  resolveMemoryPath,
  retrieveRelevantMemory,
  selectDistillationSamples,
} from "./memory.mjs";
import {
  createModelHealthTracker,
  defaultModelHealth,
} from "./model-health.mjs";
import {
  MAX_CHARS_PER_MESSAGE,
  MAX_TURNS,
  buildDialogueContextBlock,
  extractRecentDialogueTurns,
  inspectLatestTurnRadarInputs,
  inspectTranscriptSummary,
} from "./transcript.mjs";

export const GEMINI_MODEL = "gemini-4-hydrogen";
export const FAST_TRACK_MODEL = "gemini-3.5-flash-lite";
export const DEFAULT_THINKING_LEVEL = "medium";
export const DEFAULT_LENGTH_MODE = "adaptive";

const FAST_ONLY_MODEL_IDS = new Set([
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.1-flash-lite-preview",
]);

export function supportsDualTrack(modelId) {
  const m = String(modelId || "").trim();
  if (!m) return true;
  return !FAST_ONLY_MODEL_IDS.has(m);
}

export const THINKING_LEVEL_OPTIONS = [
  { id: "minimal", label: "思考: 极简" },
  { id: "low", label: "思考: 低" },
  { id: "medium", label: "思考: 中" },
  { id: "high", label: "思考: 高" },
];

export const LENGTH_MODE_OPTIONS = [
  { id: "concise", label: "简洁" },
  { id: "adaptive", label: "自适应" },
  { id: "deep", label: "深度" },
];

export const MODEL_OPTIONS = [
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen · 强推理默认",
    shortLabel: "4 Hydrogen",
    api: "interactions",
    supportsThinking: true,
    supportedThinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-3.8-flash",
    label: "Gemini 3.8 Flash · 稳快推理",
    shortLabel: "3.8 Flash",
    api: "interactions",
    supportsThinking: true,
    supportedThinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-argon",
    label: "Gemini 4 Argon · 高效前沿",
    shortLabel: "4 Argon",
    api: "interactions",
    supportsThinking: true,
    supportedThinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon · 旗舰快思考",
    shortLabel: "4 Neon",
    api: "interactions",
    supportsThinking: true,
    supportedThinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon · 顶级深思考",
    shortLabel: "4 Carbon",
    api: "interactions",
    supportsThinking: true,
    supportedThinkingLevels: ["low", "medium", "high"],
  },
  {
    id: "gemini-3-flash-preview",
    label: "Gemini 3 Flash · 兼容预览",
    shortLabel: "3 Flash",
    api: "generateContent",
    supportsThinking: true,
    supportedThinkingLevels: ["minimal", "low", "medium", "high"],
  },
  {
    id: "gemini-3.5-flash-lite",
    label: "Flash-Lite 3.5 · 轻量极速",
    shortLabel: "Flash-Lite 3.5",
    api: "interactions",
    supportsThinking: true,
    supportedThinkingLevels: ["minimal", "low", "medium", "high"],
  },
  {
    id: "gemini-3.1-flash-lite",
    label: "Flash-Lite 3.1 · 稳定兜底",
    shortLabel: "Flash-Lite 3.1",
    api: "generateContent",
    supportsThinking: true,
    supportedThinkingLevels: ["minimal", "low", "medium", "high"],
  },
];

const THINKING_BUDGETS = {
  minimal: { maxOutputTokens: 1024, primaryMs: 5_000, finalMs: 9_000 },
  low: { maxOutputTokens: 2048, primaryMs: 8_500, finalMs: 14_000 },
  medium: { maxOutputTokens: 4096, primaryMs: 15_000, finalMs: 18_000 },
  high: { maxOutputTokens: 8192, primaryMs: 19_000, finalMs: 28_000 },
};

const FLAGSHIP_SLOW_MODELS = new Set(["gemini-4-neon", "gemini-4-carbon"]);

const FLAGSHIP_SLOW_TIMEOUT_BUDGETS = {
  minimal: { primaryMs: 7_000, finalMs: 11_000 },
  low: { primaryMs: 15_000, finalMs: 20_000 },
  medium: { primaryMs: 22_000, finalMs: 28_000 },
  high: { primaryMs: 28_000, finalMs: 36_000 },
};

/**
 * 按模型档位与有效思考深度解析单次请求超时预算（旗舰深思模型放宽，常规模型保持低延迟熔断）
 */
export function resolveAttemptTimeoutMs(
  modelId,
  effectiveThinking = DEFAULT_THINKING_LEVEL,
  hasMore = true
) {
  const normalizedModel = String(modelId || "").trim();
  const normalizedThinking = normalizeThinkingLevel(effectiveThinking);
  const table = FLAGSHIP_SLOW_MODELS.has(normalizedModel)
    ? FLAGSHIP_SLOW_TIMEOUT_BUDGETS
    : THINKING_BUDGETS;
  const budget = table[normalizedThinking] || table.medium;
  return hasMore ? budget.primaryMs : budget.finalMs;
}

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
  "draft_polish",
];

const CANDIDATE_JSON_SCHEMA = {
  type: "object",
  properties: {
    scene: {
      type: "string",
      enum: SCENE_ENUM,
    },
    radarNote: {
      type: "string",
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

export const STEER_ACTIONS = [
  {
    id: "sharper",
    label: "更严",
    instruction:
      "去掉客套与委婉缓冲，语气果断有压迫感，直指根因、边界风险或敷衍隐患；保持自然口语，不用加粗或八股模板。",
  },
  {
    id: "shorter",
    label: "缩一半",
    instruction:
      "把原句压缩到原长度一半以内（中文尽量 <= 28 字），保留最核心对象与动作，砍掉一切铺垫废话，单句直给。",
  },
  {
    id: "add_verify",
    label: "补验收",
    instruction:
      "在原意基础上补齐明确的验收标准、实测证据或最小改动边界，要求拿真实结果说话；保持精炼自然，别写成长篇清单。",
  },
  {
    id: "bulletize",
    label: "拆要点",
    instruction:
      "把原句重排为 2～3 行编号短分点（1. / 2. / 3.），每点短平快且相互独立，方便逐条落实；禁用加粗星号与 Markdown 标题。",
  },
  {
    id: "pushback",
    label: "唱反调",
    instruction:
      "保留用户关注的问题，但立场改为先按住节奏、质疑前提假设或指出当前方向过度设计/走偏，要求先重评或给更简替代方案再动手。",
  },
];

const STEER_ACTION_MAP = new Map(STEER_ACTIONS.map((a) => [a.id, a]));

const STEER_CASCADE = [
  {
    model: "gemini-3.5-flash-lite",
    api: "interactions",
    supportsThinking: true,
  },
  {
    model: "gemini-3.1-flash-lite",
    api: "generateContent",
    supportsThinking: true,
  },
  {
    model: "gemini-3.8-flash",
    api: "generateContent",
    supportsThinking: true,
  },
];

const STEER_JSON_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string" },
  },
  required: ["text"],
};

const DISTILL_JSON_SCHEMA = {
  type: "object",
  properties: {
    rules: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          rule: { type: "string" },
          evidence: { type: "string" },
          overlapHint: { type: "string" },
        },
        required: ["title", "rule", "evidence"],
      },
    },
  },
  required: ["rules"],
};

const VALID_THINKING_IDS = new Set(THINKING_LEVEL_OPTIONS.map((t) => t.id));
const VALID_LENGTH_MODE_IDS = new Set(LENGTH_MODE_OPTIONS.map((m) => m.id));

// 内存结果缓存：同一会话同一 anchorStep、画像mtime、记忆mtime、模型、思考深度与详略模式未变时不重复消耗配额
const predictionCache = new Map();
const MAX_CACHE_ENTRIES = 32;

// 每个会话上一次预测快照，用于被动检测用户在主对话框真实发出的下一句并沉淀到私有记忆（上限 32 会话）
const lastPredictionByConv = new Map();
const MAX_LAST_PREDICTION_CONVS = 32;

let cachedUserApiKey = { checkedAt: 0, key: "" };
let cachedWinProxy = { checkedAt: 0, proxyUrl: null };

function normalizeThinkingLevel(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (VALID_THINKING_IDS.has(s)) return s;
  return DEFAULT_THINKING_LEVEL;
}

export function normalizeLengthMode(raw) {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (VALID_LENGTH_MODE_IDS.has(s)) return s;
  return DEFAULT_LENGTH_MODE;
}

function getModelMeta(modelId) {
  return (
    MODEL_OPTIONS.find((m) => m.id === modelId) || {
      id: modelId,
      label: modelId,
      shortLabel: modelId,
      api: "generateContent",
      supportsThinking: false,
      supportedThinkingLevels: [],
    }
  );
}

/**
 * 将请求思考深度夹紧到目标模型官方支持的范围（例如 Gemini 4 / 3.8 Flash 最低支持 low，收到 minimal 自动升为 low）
 */
export function resolveEffectiveThinkingLevel(modelId, requestedLevel) {
  const normalized = normalizeThinkingLevel(requestedLevel);
  const meta = getModelMeta(modelId);
  const supported = Array.isArray(meta.supportedThinkingLevels)
    ? meta.supportedThinkingLevels
    : [];
  if (!meta.supportsThinking || supported.length === 0) {
    return normalized;
  }
  if (supported.includes(normalized)) {
    return normalized;
  }
  if (normalized === "minimal" && supported.includes("low")) {
    return "low";
  }
  return supported.includes(DEFAULT_THINKING_LEVEL)
    ? DEFAULT_THINKING_LEVEL
    : supported[0];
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
        tlsSocket.on("error", (err) =>
          fail(makeStagedError(err.message, "upstream_request"))
        );

        const req = https.request(
          {
            hostname: targetUrl.hostname,
            port: targetPort,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: "POST",
            headers: {
              ...headers,
              Connection: "close",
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
              tlsSocket.destroy();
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

async function postGeminiJson(
  endpoint,
  apiKey,
  payloadObj,
  { upstreamTimeoutMs = 22_000, extraHeaders = {} } = {}
) {
  const targetUrl = new URL(endpoint);
  const bodyStr = JSON.stringify(payloadObj);
  const headers = {
    "Content-Type": "application/json",
    "x-goog-api-key": apiKey,
    ...extraHeaders,
  };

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

function sanitizeCandidateLine(
  raw,
  { allowMultiline = true, maxChars = 420 } = {}
) {
  let s = String(raw ?? "").replace(/\r\n/g, "\n").trim();
  if (!allowMultiline) {
    s = s
      .replace(/\n+/g, " ")
      .replace(/^\s*(?:[\d①②③④]+[.、)）]\s*|[-*•]\s*)/, "")
      .replace(/\*\*/g, "")
      .replace(/^["'“”「」]+|["'“”「」]+$/g, "")
      .trim();
  } else {
    const rawLines = s
      .split("\n")
      .map((line) => line.replace(/\*\*/g, "").trim())
      .filter(Boolean);
    if (rawLines.length <= 1) {
      s = (rawLines[0] || "")
        .replace(/^\s*(?:[\d①②③④]+[.、)）]\s*|[-*•]\s*)/, "")
        .replace(/^["'“”「」]+|["'“”「」]+$/g, "")
        .trim();
    } else {
      // 保留合理的多行短分点（最多 5 行），剥离最外层误加的引号
      s = rawLines
        .slice(0, 5)
        .join("\n")
        .replace(/^["'“”「」]+|["'“”「」]+$/g, "")
        .trim();
    }
  }
  if (s.length > maxChars) {
    s = `${s.slice(0, maxChars - 2).trimEnd()}…`;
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

export function normalizeCandidates(
  rawParsed,
  { allowMultiline = true, maxChars = 420 } = {}
) {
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
    const text = sanitizeCandidateLine(item.text || "", {
      allowMultiline,
      maxChars,
    });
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

export function buildAttemptCascade(requestedModel) {
  const rawModel = String(requestedModel || "").trim() || GEMINI_MODEL;
  const model =
    rawModel === "gemini-helium"
      ? GEMINI_MODEL
      : rawModel === "gemini-3.1-flash-lite-preview"
        ? "gemini-3.1-flash-lite"
        : rawModel;

  const g4N = {
    model: "gemini-4-neon",
    api: "generateContent",
    supportsThinking: true,
  };
  const g4H = {
    model: "gemini-4-hydrogen",
    api: "generateContent",
    supportsThinking: true,
  };
  const g38F = {
    model: "gemini-3.8-flash",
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
    supportsThinking: true,
  };
  const g31FL = {
    model: "gemini-3.1-flash-lite",
    api: "generateContent",
    supportsThinking: true,
  };

  let raw;
  if (model === "gemini-4-carbon") {
    raw = [
      { model: "gemini-4-carbon", api: "interactions", supportsThinking: true },
      { model: "gemini-4-neon", api: "interactions", supportsThinking: true },
      g4H,
      g38F,
      g35FL,
      g31FL,
    ];
  } else if (model === "gemini-4-argon") {
    raw = [
      { model: "gemini-4-argon", api: "interactions", supportsThinking: true },
      g4H,
      g38F,
      g35FL,
      g31FL,
    ];
  } else if (model === "gemini-4-neon") {
    raw = [
      { model: "gemini-4-neon", api: "interactions", supportsThinking: true },
      g4N,
      g4H,
      g38F,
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
      g38F,
      g35FL,
      g31FL,
    ];
  } else if (model === "gemini-3.8-flash") {
    raw = [
      { model: "gemini-3.8-flash", api: "interactions", supportsThinking: true },
      g38F,
      g4H,
      g35FL,
      g31FL,
    ];
  } else if (model === "gemini-3-flash-preview") {
    raw = [g3F, g38F, g4H, g35FL, g31FL];
  } else if (model === "gemini-3.5-flash-lite") {
    raw = [
      {
        model: "gemini-3.5-flash-lite",
        api: "interactions",
        supportsThinking: true,
      },
      g35FL,
      g31FL,
    ];
  } else if (model === "gemini-3.1-flash-lite") {
    raw = [g31FL, g35FL];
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

function buildInteractionsRequest(
  attempt,
  {
    personaPrompt,
    userPrompt,
    thinkingLevel,
    maxOutputTokens,
    responseSchema = CANDIDATE_JSON_SCHEMA,
  }
) {
  const effectiveThinking = resolveEffectiveThinkingLevel(
    attempt.model,
    thinkingLevel
  );
  const generationConfig = {
    max_output_tokens: maxOutputTokens,
  };
  if (attempt.supportsThinking) {
    generationConfig.thinking_level = effectiveThinking;
  }

  return {
    endpoint: "https://generativelanguage.googleapis.com/v1beta/interactions",
    extraHeaders: { "Api-Revision": INTERACTIONS_API_REVISION },
    effectiveThinking,
    body: {
      model: attempt.model,
      system_instruction: personaPrompt,
      input: userPrompt,
      store: false,
      generation_config: generationConfig,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: responseSchema,
      },
    },
  };
}

function buildGenerateContentRequest(
  attempt,
  {
    personaPrompt,
    userPrompt,
    thinkingLevel,
    maxOutputTokens,
    forceRefresh,
    responseSchema = CANDIDATE_JSON_SCHEMA,
  }
) {
  const effectiveThinking = resolveEffectiveThinkingLevel(
    attempt.model,
    thinkingLevel
  );
  const generationConfig = {
    maxOutputTokens,
    responseMimeType: "application/json",
    responseSchema,
  };
  if (attempt.supportsThinking) {
    generationConfig.thinkingConfig = {
      thinkingLevel: effectiveThinking.toUpperCase(),
    };
  } else {
    generationConfig.temperature = forceRefresh ? 0.72 : 0.35;
  }

  return {
    endpoint: `https://generativelanguage.googleapis.com/v1beta/models/${attempt.model}:generateContent`,
    extraHeaders: {},
    effectiveThinking,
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

async function executeGeminiCascade({
  cascade,
  personaPrompt,
  userPrompt,
  responseSchema = CANDIDATE_JSON_SCHEMA,
  thinkingLevel = DEFAULT_THINKING_LEVEL,
  lengthMode = DEFAULT_LENGTH_MODE,
  maxOutputTokensOverride = null,
  maxOutputTokensResolver = null,
  primaryTimeoutMsOverride = null,
  finalTimeoutMsOverride = null,
  forceRefresh = false,
  apiKey,
  customTransport = null,
  healthTracker = null,
}) {
  // 离线 mock 测试未显式传入 healthTracker 时使用隔离实例，避免用例间熔断状态串扰
  const tracker =
    healthTracker ||
    (customTransport ? createModelHealthTracker() : defaultModelHealth);
  const { ordered, bypassedPrimary, bypassReason } =
    tracker.prioritizeCascade(cascade);

  let usedAttempt = ordered[0];
  let usedEffectiveThinking = resolveEffectiveThinkingLevel(
    ordered[0].model,
    thinkingLevel
  );
  let firstFailReason = bypassedPrimary ? bypassReason : "";
  let httpRes = null;
  let lastError = null;
  let skipRemainingInteractions = false;

  for (let i = 0; i < ordered.length; i++) {
    const attempt = ordered[i];
    if (skipRemainingInteractions && attempt.api === "interactions") {
      continue;
    }

    const hasMore = ordered
      .slice(i + 1)
      .some((next) => !(skipRemainingInteractions && next.api === "interactions"));
    const effectiveThinking = resolveEffectiveThinkingLevel(
      attempt.model,
      thinkingLevel
    );
    const attemptBudget =
      THINKING_BUDGETS[effectiveThinking] || THINKING_BUDGETS.medium;
    const maxOutputTokens =
      typeof maxOutputTokensResolver === "function"
        ? maxOutputTokensResolver(effectiveThinking, attemptBudget)
        : typeof maxOutputTokensOverride === "number" &&
            maxOutputTokensOverride > 0
          ? maxOutputTokensOverride
          : lengthMode === "deep"
            ? Math.max(attemptBudget.maxOutputTokens, 4096)
            : attemptBudget.maxOutputTokens;
    const primaryMs =
      typeof primaryTimeoutMsOverride === "number" &&
      primaryTimeoutMsOverride > 0
        ? primaryTimeoutMsOverride
        : resolveAttemptTimeoutMs(attempt.model, effectiveThinking, true);
    const finalMs =
      typeof finalTimeoutMsOverride === "number" && finalTimeoutMsOverride > 0
        ? finalTimeoutMsOverride
        : resolveAttemptTimeoutMs(attempt.model, effectiveThinking, false);
    const attemptTimeoutMs = hasMore ? primaryMs : finalMs;

    const reqSpec =
      attempt.api === "interactions"
        ? buildInteractionsRequest(attempt, {
            personaPrompt,
            userPrompt,
            thinkingLevel: effectiveThinking,
            maxOutputTokens,
            responseSchema,
          })
        : buildGenerateContentRequest(attempt, {
            personaPrompt,
            userPrompt,
            thinkingLevel: effectiveThinking,
            maxOutputTokens,
            forceRefresh,
            responseSchema,
          });

    usedAttempt = attempt;
    usedEffectiveThinking = reqSpec.effectiveThinking || effectiveThinking;
    const attemptStartedAt = Date.now();

    try {
      const res = customTransport
        ? await customTransport(reqSpec.endpoint, reqSpec.body, attempt.model, {
            api: attempt.api,
            headers: reqSpec.extraHeaders,
            thinkingLevel: usedEffectiveThinking,
            lengthMode,
          })
        : await postGeminiJson(reqSpec.endpoint, apiKey, reqSpec.body, {
            upstreamTimeoutMs: attemptTimeoutMs,
            extraHeaders: reqSpec.extraHeaders,
          });
      httpRes = res;
      lastError = null;

      if (res.statusCode === 200) {
        tracker.recordSuccess(
          attempt.model,
          attempt.api,
          Date.now() - attemptStartedAt
        );
        break;
      }

      tracker.recordFailure(attempt.model, attempt.api, {
        statusCode: res.statusCode,
        isTimeout: res.statusCode === 408,
      });

      const hasGenerateContentFallback = ordered
        .slice(i + 1)
        .some((next) => next.api === "generateContent");
      const canFallbackOn400 =
        res.statusCode === 400 &&
        attempt.api === "interactions" &&
        hasGenerateContentFallback;

      if (canFallbackOn400) {
        if (!firstFailReason) firstFailReason = "HTTP 400";
        skipRemainingInteractions = true;
        continue;
      }

      if (hasMore && RETRYABLE_STATUS_CODES.has(res.statusCode)) {
        if (!firstFailReason) firstFailReason = `HTTP ${res.statusCode}`;
        continue;
      }
      break;
    } catch (err) {
      lastError = err;
      httpRes = null;
      const isTimeout =
        err?.stage === "upstream_request" ||
        /timeout/i.test(String(err?.message || ""));
      if (isTimeout) {
        tracker.recordFailure(attempt.model, attempt.api, {
          statusCode: 0,
          isTimeout: true,
        });
      }
      if (hasMore && isTimeout) {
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
    throw new Error("模型输出未能解析为合法结构化 JSON");
  }

  return {
    parsedOutput,
    usedAttempt,
    usedEffectiveThinking,
    firstFailReason,
    bypassedPrimary,
    bypassReason,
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

function formatFriendlyGeminiError(statusCode, rawBody, apiKey) {
  if (statusCode === 503) {
    return "Gemini 当前强推理模型高峰繁忙 (503)，已逐级重试备用模型仍繁忙，请稍后点「换一批」再试。";
  }
  if (statusCode === 429) {
    return "Gemini 当前账户配额或频率达上限 (429)，请在顶栏切换至 4 Hydrogen / 3.8 Flash，或稍后再试。";
  }
  if (statusCode === 401 || statusCode === 403) {
    return `GEMINI_API_KEY 无效或无访问权限 (${statusCode})，请检查环境变量配置。`;
  }
  if (statusCode === 404) {
    return "所选模型当前不可用 (404)，请在顶栏切换至 4 Hydrogen / 3.8 Flash 重试。";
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

function computeQuickPhrasesSignature(quickPhrases) {
  if (!Array.isArray(quickPhrases) || quickPhrases.length === 0) return "";
  return quickPhrases
    .map((p) => `${String(p?.label || "").trim()}:${String(p?.text || "").trim()}`)
    .join("|");
}

function buildLengthDirective(lengthMode) {
  if (lengthMode === "concise") {
    return (
      `【长度与版式：简洁模式】\n` +
      `- 全部采用单段纯文本（不换行分点），极简干脆、零废话。\n` +
      `- 第 1 条（★ 首推）：中文 **6～35 字**（英文 4～20 词），直接顺接 AI 结尾钩子。\n` +
      `- 第 2～4 条：中文 **12～75 字**（英文 8～40 词），一针见血。`
    );
  }
  if (lengthMode === "deep") {
    return (
      `【长度与版式：深度专业模式】\n` +
      `- 全部 4 条均为资深 Owner / 架构师级高信息密度专业指令。\n` +
      `- 中文 **60～160 字**（硬上限 180 字）；英文 **32～95 词**（硬上限 110 词）。\n` +
      `- 当同时涵盖 2～3 个要点（背景判断 + 约束边界 + 对标/验收标准）时，主动用清晰的 2～3 行编号短分点（1. / 2. / 3.），不要使用加粗或 Markdown 标题。`
    );
  }
  return (
    `【长度与版式：自适应弹性分级（默认）】\n` +
    `- **绝不为凑字数硬塞套话**，按各条真实意图自适应长度：\n` +
    `- 第 1 条（★ 顺势首推）：直接回应 <ai_closing_hook> 抛出的钩子。如果适合果断拍板/授权执行就 **6～40 字**（英文 4～24 词）；若需附带核心约束就 **35～85 字**（英文 20～48 词），单段直出。\n` +
    `- 第 2 条（专业深指令 / Spec）：放宽到中文 **55～160 字**（硬上限 180 字；英文 30～90 词），讲清对象、原则/标杆标准、关键边界与验收口径；涉及多点时允许使用 2～3 行短分点（1. / 2. / 3.）。\n` +
    `- 第 3～4 条（本质追问 / 换轨控节奏）：中文 **18～120 字**（英文 10～68 词），按实际表达需要自然定长，可用短句也可用 2 行分点。`
  );
}

function buildExecutionSignalsBlock(signals, gitState = null) {
  const lines = [];
  if (signals && typeof signals === "object") {
    if (Array.isArray(signals.editedFiles) && signals.editedFiles.length > 0) {
      lines.push(`本轮修改文件：${signals.editedFiles.join(", ")}`);
    }
    if (Array.isArray(signals.touchedFiles) && signals.touchedFiles.length > 0) {
      lines.push(`本轮触达文件：${signals.touchedFiles.join(", ")}`);
    }
    if (Array.isArray(signals.toolKinds) && signals.toolKinds.length > 0) {
      lines.push(`本轮动作类型：${signals.toolKinds.join(" / ")}`);
    }
    const verifiableEdited = Array.isArray(signals.verifiableEditedFiles)
      ? signals.verifiableEditedFiles
      : Array.isArray(signals.editedFiles)
        ? signals.editedFiles
        : [];
    if (verifiableEdited.length > 0) {
      lines.push(
        signals.ranVerifyCommand
          ? "验证状态：本轮已执行测试或构建验证命令。"
          : "验证状态：本轮修改了代码/配置文件，但尚未见测试或构建验证命令。"
      );
    } else if (signals.ranVerifyCommand) {
      lines.push("验证状态：本轮已执行测试或构建验证命令。");
    }
    if (signals.hadToolError) {
      lines.push("状态提示：本轮工具执行出现过异常或失败。");
    }
    if (signals.hasPendingSteps) {
      lines.push("状态提示：当前任务清单仍有未完成步骤。");
    }
  }
  const gitLine = formatWorkspaceGitLine(gitState);
  if (gitLine) {
    lines.push(gitLine);
  }
  return lines.join("\n");
}

function formatMemoryFewShots(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return "";
  return entries
    .map((e) => {
      const hookPart = e.aiHook
        ? `AI结尾「${e.aiHook.replace(/\n+/g, " ").slice(0, 90)}」 -> `
        : "";
      const tag = e.pinned
        ? "★ 黄金样本"
        : e.outcome === "exact_hit"
          ? "已采纳"
          : e.outcome === "edited_hit"
            ? "用户改写"
            : "用户亲写";
      return `- [${tag}] ${hookPart}我真实发了：「${e.userReply}」`;
    })
    .join("\n");
}

function detectPassiveUserTurnFeedback(
  memoryPath,
  conversationId,
  extracted,
  quickPhrases = []
) {
  if (!memoryPath || !conversationId) return;
  const prevPred = lastPredictionByConv.get(conversationId);
  if (!prevPred || typeof prevPred.basedOnStepIndex !== "number") return;

  const turns = Array.isArray(extracted?.turns) ? extracted.turns : [];
  // 精确匹配紧接在 prevPred.basedOnStepIndex 之后的第一条真实用户回复，避免面板隐藏跨多轮后张冠李戴
  let matchedTurn = null;
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (
      typeof t?.userStepIndex === "number" &&
      t.userStepIndex > prevPred.basedOnStepIndex
    ) {
      const prevTurn = i > 0 ? turns[i - 1] : null;
      const isDirectFollowUp =
        !prevTurn ||
        prevTurn.assistantStepIndex === prevPred.basedOnStepIndex ||
        prevTurn.userStepIndex === prevPred.basedOnStepIndex;
      if (isDirectFollowUp) {
        matchedTurn = t;
      }
      break;
    }
  }

  if (!matchedTurn) return;
  const newUserStep = matchedTurn.userStepIndex;
  if (prevPred.observedUserStepIndex === newUserStep) return;

  const normalizedReply = normalizeMemoryReplyText(matchedTurn.userText || "");
  if (!normalizedReply) {
    prevPred.observedUserStepIndex = newUserStep;
    return;
  }

  const lowerNormalized = normalizedReply.toLowerCase();
  const matchedQuickPhrase =
    Array.isArray(quickPhrases) &&
    quickPhrases.some((p) => {
      const pText = normalizeMemoryReplyText(p?.text || "");
      return Boolean(pText) && pText.toLowerCase() === lowerNormalized;
    });

  if (matchedQuickPhrase || !isGoodMemoryReply(normalizedReply)) {
    prevPred.observedUserStepIndex = newUserStep;
    return;
  }

  prevPred.observedUserStepIndex = newUserStep;
  const { outcome } = classifyOutcomeAgainstCandidates(
    normalizedReply,
    prevPred.candidates
  );
  try {
    recordStyleMemory(memoryPath, {
      conversationId,
      stepIndex: newUserStep,
      outcome,
      aiHook: prevPred.aiClosingHook || "",
      userReply: normalizedReply,
      predictedTop1: prevPred.candidates?.[0]?.text || "",
      scene: prevPred.scene || "",
      domains: prevPred.domains || [],
    });
  } catch {
    // 私有记忆写入失败绝不影响主预测链路
  }
}

/**
 * 调用选定的 Gemini 4 / 3.8 Flash / Flash-Lite 模型（Interactions API 优先，自动降级 generateContent 与备用强模型）
 * 支持：弹性字数三档（简洁/自适应/深度）、双模式草稿（扩写/专业润色）、<ai_closing_hook> 锚定、零泄露执行态与本机私有 Few-Shot 记忆
 */
export async function predictNextSentences({
  conversationId = "",
  brainDir = DEFAULT_BRAIN_DIR,
  personaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  defaultPersonaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  memoryPath = undefined,
  lastDistilledAt = "",
  model = "",
  thinkingLevel = DEFAULT_THINKING_LEVEL,
  lengthMode = DEFAULT_LENGTH_MODE,
  track = "default",
  draftHint = "",
  draftMode = "",
  quickPhrases = [],
  forceRefresh = false,
  customTransport = null,
  healthTracker = null,
} = {}) {
  const startedAtMs = Date.now();
  const apiKey = customTransport ? "mock-key" : resolveGeminiApiKey();
  if (!apiKey) {
    throw new Error(
      "未检测到环境变量 GEMINI_API_KEY，请先在系统用户环境变量中配置后再试。"
    );
  }

  const trimmedDraft = String(draftHint || "").trim().slice(0, 600);
  const cleanConvId = String(conversationId || "").trim();
  const normalizedTrack =
    track === "fast" || track === "deep" ? track : "default";
  const isFastTrack = normalizedTrack === "fast" && !trimmedDraft;
  const transcriptPath = cleanConvId
    ? getTranscriptPath(cleanConvId, brainDir)
    : null;
  const hasTranscriptFile = Boolean(transcriptPath && fs.existsSync(transcriptPath));

  if (!hasTranscriptFile && !trimmedDraft) {
    throw new Error(`未找到目标会话的本地记录 (${cleanConvId})`);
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

  // 离线 mock 测试未显式传入 memoryPath 时不读写本机真实 plugin_data 记忆，保证隔离干净
  const effectiveMemoryPath =
    typeof memoryPath === "string"
      ? memoryPath
      : customTransport
        ? ""
        : resolveMemoryPath({ personaPath: resolvedPersonaPath });

  const requestedModel = isFastTrack
    ? FAST_TRACK_MODEL
    : String(model || "").trim() || GEMINI_MODEL;
  const normalizedThinkingLevel = isFastTrack
    ? "minimal"
    : normalizeThinkingLevel(thinkingLevel);
  const normalizedLengthMode = normalizeLengthMode(lengthMode);

  let extracted = {
    turns: [],
    initialUserGoal: "",
    userStyleSamples: [],
    aiClosingHook: "",
    executionSignals: {
      touchedFiles: [],
      editedFiles: [],
      verifiableEditedFiles: [],
      toolKinds: [],
      hadToolError: false,
      hasPendingSteps: false,
      ranVerifyCommand: false,
    },
    latestRawUserText: "",
    lastAssistantStepIndex: null,
    lastUserStepIndex: null,
  };
  let summary = null;

  if (hasTranscriptFile) {
    extracted = extractRecentDialogueTurns(transcriptPath, {
      maxTurns: MAX_TURNS,
      maxCharsPerMessage: MAX_CHARS_PER_MESSAGE,
    });
    summary = inspectTranscriptSummary(transcriptPath);
    detectPassiveUserTurnFeedback(
      effectiveMemoryPath,
      cleanConvId,
      extracted,
      quickPhrases
    );
  }

  if (extracted.turns.length === 0 && !trimmedDraft) {
    throw new Error("当前会话暂无可提取的用户与 AI 纯文本对话记录。");
  }

  const memoryMtimeMs = effectiveMemoryPath
    ? getStyleMemoryMtimeMs(effectiveMemoryPath)
    : 0;

  const anchorStep =
    extracted.turns.length > 0
      ? Math.max(
          extracted.lastAssistantStepIndex ?? -1,
          extracted.lastUserStepIndex ?? -1,
          0
        )
      : null;
  const phraseSig = computeQuickPhrasesSignature(quickPhrases);
  const cacheKey = `${cleanConvId}:${anchorStep}:${Math.trunc(personaMtimeMs)}:${Math.trunc(memoryMtimeMs)}:${requestedModel}:${normalizedThinkingLevel}:${normalizedLengthMode}:${normalizedTrack}:${phraseSig}`;

  if (!forceRefresh && !trimmedDraft && predictionCache.has(cacheKey)) {
    const cached = predictionCache.get(cacheKey);
    return {
      ...cached,
      memoryStats: effectiveMemoryPath
        ? computeMemoryStats(effectiveMemoryPath, 20, { lastDistilledAt })
        : cached.memoryStats || null,
      fromCache: true,
      durationMs: 0,
    };
  }

  const contextBlock =
    extracted.turns.length > 0
      ? buildDialogueContextBlock(extracted.turns)
      : "（当前为新对话或暂无历史轨迹，请直接结合用户草稿与画像生成）";
  const initialGoal = String(extracted.initialUserGoal || "").trim();
  const latestUserText =
    extracted.turns[extracted.turns.length - 1]?.userText || "";
  const showInitialGoal =
    Boolean(initialGoal) && initialGoal !== latestUserText;

  const aiClosingHook = String(extracted.aiClosingHook || "").trim();
  const domains = detectDialogueDomains({
    initialUserGoal: initialGoal,
    aiClosingHook,
    recentTurns: extracted.turns,
    executionSignals: extracted.executionSignals,
  });
  const domainLabels = formatDomainLabels(domains);
  const domainOverlayBlock = buildDomainOverlayBlock(domains);
  const gitState = inspectWorkspaceGitState(
    extracted.executionSignals?._rawPathsForGitOnly || []
  );
  const execSignalsBlock = buildExecutionSignalsBlock(
    extracted.executionSignals,
    gitState
  );
  const styleSamples = Array.isArray(extracted.userStyleSamples)
    ? extracted.userStyleSamples
    : [];

  const recalledMemories = effectiveMemoryPath
    ? retrieveRelevantMemory(effectiveMemoryPath, {
        aiHook: aiClosingHook,
        currentContext: `${initialGoal} ${trimmedDraft}`.trim(),
        domains,
        limit: 4,
      })
    : [];
  const memoryBlock = formatMemoryFewShots(recalledMemories);

  const sections = [];
  if (showInitialGoal) {
    sections.push(`<initial_goal>\n${initialGoal}\n</initial_goal>`);
  }
  if (aiClosingHook) {
    sections.push(
      `<ai_closing_hook>\n${aiClosingHook}\n</ai_closing_hook>`
    );
  }
  if (domainOverlayBlock) {
    sections.push(
      `<domain_focus domains="${domains.join(",")}">\n${domainOverlayBlock}\n</domain_focus>`
    );
  }
  if (execSignalsBlock) {
    sections.push(
      `<latest_execution_signals>\n${execSignalsBlock}\n</latest_execution_signals>`
    );
  }
  if (memoryBlock) {
    sections.push(
      `<personal_history_memory count="${recalledMemories.length}">\n${memoryBlock}\n</personal_history_memory>`
    );
  }
  if (styleSamples.length > 0) {
    sections.push(
      `<user_real_style_samples>\n` +
        styleSamples.map((s) => `- ${s.replace(/\n+/g, " / ")}`).join("\n") +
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

  const lengthDirective = buildLengthDirective(normalizedLengthMode);
  const resolvedDraftMode = trimmedDraft
    ? draftMode === "polish" ||
      draftMode === "expand"
      ? draftMode
      : trimmedDraft.length > 25 || trimmedDraft.includes("\n")
        ? "polish"
        : "expand"
    : "";

  let taskDirective;
  if (resolvedDraftMode === "polish") {
    sections.push(`<draft_hint mode="polish">\n${trimmedDraft}\n</draft_hint>`);
    taskDirective =
      `<thinking_focus>\n` +
      `输出前快速完成三步推理（不要把推理写进 JSON）：\n` +
      `1) 彻底吃透 <draft_hint> 里用户想表达的全部核心诉求、质疑点、情绪锋芒与隐含验收标准，绝不私自阉割任何一条意图。\n` +
      `2) 对照 <ai_closing_hook> 和 <latest_execution_signals>，把口语化/发散的表述压缩提纯为精准、高掌控感、一轮能落地的专业指令，去掉重复口水词但保留用户的直白力道。\n` +
      `3) 绝不改写成客套官话或“# Role / # Constraints”八股。\n` +
      `</thinking_focus>\n\n` +
      `${lengthDirective}\n\n` +
      `【长口语一键专业化润色模式】：我刚在输入框写/语音转了一段较长的原始想法 <draft_hint>。\n` +
      `请结合上下文把这段原话润色成 **4 个不同力度与结构的直接可发版本**（scene 固定输出 "draft_polish"，每条 tag 2～6 字）：\n` +
      `1. 第 1 条（★ 精炼直发）：最忠实还原我原意与语气的顺滑直发版，去掉口语冗余即可直接发出。\n` +
      `2. 第 2 条（专业单段）：资深 Owner / 架构师级高密度专业单段，补齐关键对象、判断标准与交付口径。\n` +
      `3. 第 3 条（结构分点）：把我的诉求拆成 2～4 行清晰编号短分点（1. / 2. / 3.），条理极强、方便 AI 逐条落实（简洁模式下改为紧凑单段）。\n` +
      `4. 第 4 条（犀利倒逼）：保留我原话的锋芒，去掉情绪废话，改成更具压迫感与验收约束的本质追问/高标准指令。`;
  } else if (resolvedDraftMode === "expand") {
    sections.push(`<draft_hint mode="expand">\n${trimmedDraft}\n</draft_hint>`);
    taskDirective =
      `<thinking_focus>\n` +
      `输出前快速完成三步推理（不要把推理写进 JSON）：\n` +
      `1) 结合 <ai_closing_hook>、<recent_dialogue> 和 <latest_execution_signals>，读懂 <draft_hint> 这半截词真正想让 AI 做什么。\n` +
      `2) 参考 <personal_history_memory> 与 <user_real_style_samples> 的真实表达习惯，补足具体对象、期望标准与边界。\n` +
      `3) 4 条必须角度明显错开，不生硬套话。\n` +
      `</thinking_focus>\n\n` +
      `${lengthDirective}\n\n` +
      `【草稿关键词扩写模式】：我正在输入框写了半截关键词 <draft_hint>。\n` +
      `请结合上下文（若暂无历史对话则直接围绕草稿意图）把 <draft_hint> 扩写成 **4 条**可直接发送的精准指令（scene 固定输出 "draft_expand"，每条 tag 2～6 字）：\n` +
      `1. 第 1 条（★ 顺势补全）：最自然贴合原意、直接就能发出的版本（不必硬凑冗长套话）。\n` +
      `2. 第 2 条（专业深写）：补齐具体目标、行业/质量标准与交付验收的专业版（自适应/深度模式下可 2～3 行短分点）。\n` +
      `3. 第 3 条（本质追问）：先查根因、对标标杆或追问边界后再动手的稳妥版。\n` +
      `4. 第 4 条（节奏控制）：收束范围、拆阶段或调用工作流（如先做方案对齐/直接闭环交付）的节奏版。`;
  } else {
    const refreshDirective = forceRefresh
      ? `\n（主动点击了「换一批」序号 ${Date.now() % 10000}：请换一组更精准、切入角度完全不同的下一句，避免重复常规套话。）`
      : "";
    taskDirective =
      `<thinking_focus>\n` +
      `输出前先完成三步“读心”推理（不要把推理写进 JSON）：\n` +
      `1) **死盯结尾钩子**：重点看 <ai_closing_hook>（AI 最后 1～2 段问了什么、给了什么方案/交付、留下了什么待拍板项），并对照 <initial_goal> 与 <latest_execution_signals>（刚动过哪些文件、有没有报错/未完步骤），锁定此刻用户心里**概率最高、最顺理成章想脱口而出的下一拍**。\n` +
      `2) **对齐用户真实习惯**：仔细参考 <personal_history_memory>（你以前遇到类似结尾真实发了什么）和 <user_real_style_samples>，模仿用户真实的决策风格、掌控感与语言习惯（中文出中文，英文出英文），彻底摒弃“每条都硬塞‘不动无关文件+贴日志’”的机械八股味。\n` +
      `3) **4 轨分工、各司其职**：按真实实用概率倒排 4 条，不要让 4 条挤在同一个审慎维度里打转。\n` +
      `</thinking_focus>\n\n` +
      `${lengthDirective}\n\n` +
      `请站在**高水准项目 Owner / 资深技术负责人**的视角，紧扣最后一轮对话，预测我此刻最想发出的 **4 条下一句**：\n` +
      `1. 先判定 scene（五选一）：answer_choice（AI 结尾刚抛出提问/选项/待确认提案）、next_unfinished_step（<initial_goal> 或流程还有未闭环步骤）、verify_or_probe（刚产出代码/方案/内容，需要追问逻辑漏洞、实测证据或去 AI 味）、trim_or_redirect（方案跑偏、效果割裂或过度设计，需要纠偏重来）、wrap_up（已验证完毕，收尾提交或进入发布）。\n` +
      `2. 4 条轨道分工（自然适配当前场景，绝不生搬硬套）：\n` +
      `   - **第 1 条（★ 顺势首推）**：概率绝对第一名！严格顺接 <ai_closing_hook> 的直接下一拍。该干脆授权闭环就极简直给，该选具体方案就直接拍板，让用户一眼觉得“这就是我心里刚想说的”。\n` +
      `   - **第 2 条（专业深指令 / Spec）**：当用户想一轮高质量到位时，给出有深度、有判断标准的专业指令（自然点名具体对象/文件/问题点 + 清晰质量标准或反 AI 味/对标标杆要求 + 明确交付形态，自适应/深度模式可 2～3 行短分点）。\n` +
      `   - **第 3 条（本质追问 / 犀利挑刺）**：直击 AI 刚才回复中最可疑的逻辑漏洞、未经证实的前提、可能被误导的根因、或效果生硬/平庸之处。\n` +
      `   - **第 4 条（换轨 / 节奏控制）**：根据当前复杂度给出高杠杆节奏动作（如复杂变更前先用 \`/plan\` 对齐、大工程拉 \`/swarm\` 并行、先停手访谈定边界、或直接收尾提交）。仅在真正契合时才建议斜杠命令。\n` +
      `3. 严禁重复 <quick_keypad_phrases> 里已放在底部键盘上的泛泛万金油（如单写“继续”）。\n` +
      `4. 严禁礼貌客套（“好的谢谢/辛苦了/麻烦你”）、空心黑话（“赋能/抓手/底层逻辑/深度优化”）、加粗星号、表情符号、\`# Role / # Constraints\` 八股模板。\n` +
      `5. 每条附一个 2～6 字短 tag（如“顺势拍板”“专业拆解”“追问根因”“节奏控盘”），4 条角度明显错开。\n` +
      `6. 同时可选输出 radarNote（<= 26 字客观一句话点出本轮最关键未闭环点、潜在隐患或待拍板项；若一切清晰干净则输出空字符串 ""）。` +
      refreshDirective;
  }

  const userPrompt = `${sections.join("\n\n")}\n\n${taskDirective}`;

  const cascade = buildAttemptCascade(requestedModel);
  const {
    parsedOutput,
    usedAttempt,
    usedEffectiveThinking,
    firstFailReason,
    bypassedPrimary,
  } = await executeGeminiCascade({
    cascade,
    personaPrompt,
    userPrompt,
    responseSchema: CANDIDATE_JSON_SCHEMA,
    thinkingLevel: normalizedThinkingLevel,
    lengthMode: normalizedLengthMode,
    forceRefresh,
    apiKey,
    customTransport,
    healthTracker,
  });

  const allowMultiline = normalizedLengthMode !== "concise";
  const maxChars = normalizedLengthMode === "concise" ? 200 : 420;
  const candidates = normalizeCandidates(parsedOutput, {
    allowMultiline,
    maxChars,
  });
  const scene =
    typeof parsedOutput?.scene === "string" && SCENE_ENUM.includes(parsedOutput.scene)
      ? parsedOutput.scene
      : resolvedDraftMode === "polish"
        ? "draft_polish"
        : resolvedDraftMode === "expand"
          ? "draft_expand"
          : "next_unfinished_step";

  const localRadar = hasTranscriptFile
    ? buildLocalOpenLoopRadar({
        executionSignals: extracted.executionSignals,
        gitState,
        aiClosingHook,
        turnStatus: summary?.turnStatus || "ready",
      })
    : null;
  const radar = trimmedDraft
    ? localRadar
    : mergeOpenLoopRadar(
        localRadar,
        typeof parsedOutput?.radarNote === "string"
          ? parsedOutput.radarNote
          : ""
      );

  const usedModel = usedAttempt.model;
  const fallbackUsed = usedModel !== requestedModel;
  const modelMeta = getModelMeta(usedModel);
  const durationMs = Math.max(0, Date.now() - startedAtMs);
  const memoryStats = effectiveMemoryPath
    ? computeMemoryStats(effectiveMemoryPath, 20, { lastDistilledAt })
    : null;

  const result = {
    conversationId: cleanConvId || null,
    track: isFastTrack ? "fast" : trimmedDraft ? "default" : normalizedTrack,
    requestedModel,
    model: usedModel,
    modelLabel: modelMeta.shortLabel || usedModel,
    apiUsed: usedAttempt.api,
    thinkingLevel: normalizedThinkingLevel,
    effectiveThinkingLevel: usedEffectiveThinking,
    lengthMode: normalizedLengthMode,
    draftMode: resolvedDraftMode || "",
    domains,
    domainLabels,
    gitState,
    radar,
    circuitBypassed: Boolean(bypassedPrimary && fallbackUsed),
    fallbackUsed,
    fallbackReason: fallbackUsed ? firstFailReason : "",
    scene,
    isDraftExpand: Boolean(trimmedDraft),
    aiClosingHook,
    memoryUsedCount: recalledMemories.length,
    memoryStats,
    basedOnStepIndex: anchorStep,
    latestStepIndex: summary?.latestStepIndex ?? anchorStep,
    turnCountUsed: extracted.turns.length,
    candidates,
    durationMs,
    generatedAt: new Date().toISOString(),
    fromCache: false,
  };

  if (!trimmedDraft && cleanConvId) {
    if (!fallbackUsed && !result.circuitBypassed) {
      if (predictionCache.has(cacheKey)) {
        predictionCache.delete(cacheKey);
      } else if (predictionCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = predictionCache.keys().next().value;
        if (oldestKey !== undefined) predictionCache.delete(oldestKey);
      }
      predictionCache.set(cacheKey, result);
    }
    if (typeof anchorStep === "number") {
      const existingPrev = lastPredictionByConv.get(cleanConvId);
      // 强模型 deep/default 始终覆盖快照；fast 仅在尚未有当前 step 的强模型快照时写入
      if (
        !isFastTrack ||
        !existingPrev ||
        existingPrev.basedOnStepIndex !== anchorStep
      ) {
        if (lastPredictionByConv.has(cleanConvId)) {
          lastPredictionByConv.delete(cleanConvId);
        } else if (lastPredictionByConv.size >= MAX_LAST_PREDICTION_CONVS) {
          const oldestConvKey = lastPredictionByConv.keys().next().value;
          if (oldestConvKey !== undefined) {
            lastPredictionByConv.delete(oldestConvKey);
          }
        }
        lastPredictionByConv.set(cleanConvId, {
          basedOnStepIndex: anchorStep,
          aiClosingHook,
          candidates,
          scene,
          domains,
          observedUserStepIndex:
            existingPrev?.basedOnStepIndex === anchorStep
              ? existingPrev.observedUserStepIndex
              : null,
        });
      }
    }
  }

  return result;
}

/**
 * 1 秒定向微调（Micro-Steer）：对当前输入框文本执行更严 / 缩一半 / 补验收 / 拆要点 / 唱反调重塑
 * 固定走极速 Flash-Lite 级联与 minimal 思考，无历史对话（独立草稿）亦可直接运行
 */
export async function steerPromptText({
  baseText = "",
  action = "",
  conversationId = "",
  brainDir = DEFAULT_BRAIN_DIR,
  personaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  defaultPersonaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  customTransport = null,
  healthTracker = null,
} = {}) {
  const startedAtMs = Date.now();
  const cleanBase = String(baseText ?? "").trim().slice(0, 1200);
  if (!cleanBase) {
    throw new Error("缺少待微调的输入框文本");
  }

  const actionSpec = STEER_ACTION_MAP.get(String(action || "").trim());
  if (!actionSpec) {
    throw new Error(`不支持的微调动作: ${action}`);
  }

  const apiKey = customTransport ? "mock-key" : resolveGeminiApiKey();
  if (!apiKey) {
    throw new Error(
      "未检测到环境变量 GEMINI_API_KEY，请先在系统用户环境变量中配置后再试。"
    );
  }

  let personaExcerpt = "";
  try {
    const resolvedPersonaPath = ensurePersonaFile(personaPath, defaultPersonaPath);
    if (resolvedPersonaPath && fs.existsSync(resolvedPersonaPath)) {
      personaExcerpt = stripLegacyFixedSlots(
        fs.readFileSync(resolvedPersonaPath, "utf8").trim()
      ).slice(0, 1600);
    }
  } catch {
    personaExcerpt = "";
  }

  const systemInstruction = personaExcerpt
    ? `${personaExcerpt}\n\n你是提示词极速定向微调器：严格按指定动作改写用户的单条提示词，输出可直接发送的纯文本，不要客套或解释。`
    : "你是提示词极速定向微调器：严格按指定动作改写用户的单条提示词，保持原语言与高掌控感口吻，输出可直接发送的纯文本，不要客套或解释。";

  const sections = [];
  const cleanConvId = String(conversationId || "").trim();
  if (cleanConvId) {
    const transcriptPath = getTranscriptPath(cleanConvId, brainDir);
    const radarInputs =
      transcriptPath && fs.existsSync(transcriptPath)
        ? inspectLatestTurnRadarInputs(transcriptPath)
        : null;
    if (radarInputs?.aiClosingHook) {
      sections.push(
        `<ai_closing_hook>\n${radarInputs.aiClosingHook.slice(0, 280)}\n</ai_closing_hook>`
      );
    }
    if (
      Array.isArray(radarInputs?.executionSignals?.editedFiles) &&
      radarInputs.executionSignals.editedFiles.length > 0
    ) {
      sections.push(
        `<recent_edited_files>${radarInputs.executionSignals.editedFiles.join(", ")}</recent_edited_files>`
      );
    }
  }

  sections.push(`<base_prompt>\n${cleanBase}\n</base_prompt>`);
  sections.push(
    `<steer_action id="${actionSpec.id}" label="${actionSpec.label}">\n${actionSpec.instruction}\n</steer_action>`
  );
  sections.push(
    `请直接返回改写后的单条提示词 JSON（{"text": "..."}）：保持与原句相同的语言（中文出中文，英文出英文），严禁加粗星号、外层引号、表情符号或多余解释。`
  );

  const userPrompt = sections.join("\n\n");

  const { parsedOutput, usedAttempt, firstFailReason } =
    await executeGeminiCascade({
      cascade: STEER_CASCADE,
      personaPrompt: systemInstruction,
      userPrompt,
      responseSchema: STEER_JSON_SCHEMA,
      thinkingLevel: "minimal",
      maxOutputTokensResolver: (effectiveThinking, attemptBudget) =>
        effectiveThinking === "minimal"
          ? 1024
          : Math.max(2048, attemptBudget.maxOutputTokens),
      primaryTimeoutMsOverride: 4_500,
      finalTimeoutMsOverride: 8_500,
      apiKey,
      customTransport,
      healthTracker,
    });

  const allowMultiline =
    actionSpec.id === "bulletize" || cleanBase.includes("\n");
  const maxChars =
    actionSpec.id === "shorter"
      ? 260
      : Math.max(420, Math.min(1200, cleanBase.length + 220));
  const rewritten = sanitizeCandidateLine(parsedOutput?.text || "", {
    allowMultiline,
    maxChars,
  });
  if (!rewritten) {
    throw new Error("微调模型未返回有效改写文本");
  }

  const usedModel = usedAttempt.model;
  const modelMeta = getModelMeta(usedModel);
  const fallbackUsed = usedModel !== STEER_CASCADE[0].model;

  return {
    text: rewritten,
    action: actionSpec.id,
    actionLabel: actionSpec.label,
    model: usedModel,
    modelLabel: modelMeta.shortLabel || usedModel,
    apiUsed: usedAttempt.api,
    durationMs: Math.max(0, Date.now() - startedAtMs),
    fallbackUsed,
    fallbackReason: fallbackUsed ? firstFailReason : "",
  };
}

/**
 * 本地记忆画像自蒸馏（Taste Distillation）：
 * 对比用户高频钉选/改写/亲写样本与当前 persona_prompt.md，提炼 2～4 条非重复具体习惯规则建议
 */
export async function distillPersonaSuggestions({
  personaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  defaultPersonaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  memoryPath = undefined,
  model = "",
  thinkingLevel = DEFAULT_THINKING_LEVEL,
  customTransport = null,
  healthTracker = null,
} = {}) {
  const startedAtMs = Date.now();
  const apiKey = customTransport ? "mock-key" : resolveGeminiApiKey();
  if (!apiKey) {
    throw new Error(
      "未检测到环境变量 GEMINI_API_KEY，请先在系统用户环境变量中配置后再试。"
    );
  }

  const resolvedPersonaPath = ensurePersonaFile(personaPath, defaultPersonaPath);
  let personaText = "";
  try {
    personaText = fs.readFileSync(resolvedPersonaPath, "utf8").trim();
  } catch {
    throw new Error(`无法读取个人沟通画像文件: ${resolvedPersonaPath}`);
  }

  const effectiveMemoryPath =
    typeof memoryPath === "string"
      ? memoryPath
      : customTransport
        ? ""
        : resolveMemoryPath({ personaPath: resolvedPersonaPath });

  const samples = effectiveMemoryPath
    ? selectDistillationSamples(effectiveMemoryPath, 24)
    : [];
  if (samples.length < 5) {
    throw new Error(
      `本地记忆样本不足（至少需要 5 条，当前 ${samples.length} 条）`
    );
  }

  const sampleLines = samples.map((s, idx) => {
    const tag = s.pinned
      ? "★黄金"
      : s.outcome === "edited_hit"
        ? "改写"
        : s.outcome === "self_written"
          ? "亲写"
          : "直采";
    const parts = [`${idx + 1}. [${tag}]`];
    if (s.aiHook) {
      parts.push(`AI结尾「${String(s.aiHook).replace(/\n+/g, " ").slice(0, 80)}」`);
    }
    if (
      s.predictedTop1 &&
      String(s.predictedTop1).trim().toLowerCase() !==
        String(s.userReply).trim().toLowerCase()
    ) {
      parts.push(
        `原预测「${String(s.predictedTop1).replace(/\n+/g, " ").slice(0, 80)}」`
      );
    }
    parts.push(
      `我实发「${String(s.userReply).replace(/\n+/g, " ").slice(0, 160)}」`
    );
    return parts.join(" | ");
  });

  const systemInstruction =
    "你是个人沟通画像提炼助手。请基于用户历史真实发送/改写对比样本与当前画像正文，提炼 2～4 条具体、可执行、且当前画像中尚未覆盖的新习惯规则。严禁输出空洞套话（如“保持专业/简明扼要”），严禁重复已有规则；若当前画像已充分覆盖，返回空数组 rules: []。";

  const personaContext = buildPersonaContextForDistill(personaText, 4200);
  const userPrompt =
    `<current_persona>\n${personaContext}\n</current_persona>\n\n` +
    `<memory_samples count="${samples.length}">\n${sampleLines.join("\n")}\n</memory_samples>\n\n` +
    `请输出 JSON（{"rules": [{"title": "2~8字短标题", "rule": "10~65字可直接追加到画像中的具体习惯规则", "evidence": "简短说明来自哪些改写/亲写模式（<=45字）", "overlapHint": "可选<=28字只读重叠提醒，无重叠留空"}]}）：\n` +
    `- 重点关注“原预测 vs 我实发”的改写差异、★黄金样本和亲写高频习惯。\n` +
    `- 每条 rule 必须是单行纯中文可执行规则，不带序号、项目符号或加粗。\n` +
    `- 若某条建议与现有画像中某条习惯在意图上有重叠或边界需区分，可在可选字段 overlapHint 写一句 <=28 字只读提醒（绝不建议自动替换或删改既有画像）；无重叠则留空字符串。\n` +
    `- 最多 4 条，宁缺毋滥。`;

  const requestedModel = String(model || "").trim() || GEMINI_MODEL;
  const normalizedThinking = normalizeThinkingLevel(thinkingLevel);
  const cascade = buildAttemptCascade(requestedModel);

  const { parsedOutput, usedAttempt, firstFailReason } =
    await executeGeminiCascade({
      cascade,
      personaPrompt: systemInstruction,
      userPrompt,
      responseSchema: DISTILL_JSON_SCHEMA,
      thinkingLevel: normalizedThinking,
      apiKey,
      customTransport,
      healthTracker,
    });

  const rawRules = Array.isArray(parsedOutput?.rules) ? parsedOutput.rules : [];
  const prepared = rawRules
    .filter((item) => item && typeof item === "object")
    .map((item) => {
      const cleanTitle = String(item.title ?? "")
        .replace(/[\r\n*#`]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 16);
      const cleanEvidence = redactSecrets(String(item.evidence ?? ""), [apiKey])
        .replace(/\r?\n+/g, " ")
        .replace(/\*\*/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
      const cleanOverlapHint = redactSecrets(String(item.overlapHint ?? ""), [
        apiKey,
      ])
        .replace(/\r?\n+/g, " ")
        .replace(/\*\*/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 45);
      return {
        title: cleanTitle,
        rule: String(item.rule ?? "").trim(),
        evidence: cleanEvidence,
        overlapHint: cleanOverlapHint,
      };
    });

  const novelRules = filterNovelPersonaRules(personaText, prepared, 0.72).slice(
    0,
    4
  );
  const rules = novelRules.map((item, idx) => ({
    id: `r_${idx + 1}`,
    title: item.title || `习惯规则 ${idx + 1}`,
    rule: item.rule,
    evidence: item.evidence || "",
    overlapHint: item.overlapHint || "",
  }));

  const usedModel = usedAttempt.model;
  const modelMeta = getModelMeta(usedModel);
  const fallbackUsed = usedModel !== requestedModel;

  return {
    rules,
    sampleCount: samples.length,
    model: usedModel,
    modelLabel: modelMeta.shortLabel || usedModel,
    durationMs: Math.max(0, Date.now() - startedAtMs),
    fallbackUsed,
    fallbackReason: fallbackUsed ? firstFailReason : "",
  };
}
