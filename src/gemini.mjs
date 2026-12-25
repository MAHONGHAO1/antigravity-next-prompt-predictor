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

export const MODEL_OPTIONS = [
  {
    id: "gemini-3.1-flash-lite-preview",
    label: "Flash-Lite 3.1 · 极速",
  },
  {
    id: "gemini-3.5-flash-lite",
    label: "Flash-Lite 3.5 · 轻量",
    fallbackId: "gemini-3.1-flash-lite-preview",
  },
  {
    id: "gemini-helium",
    label: "Helium (Flash) · 更准",
    fallbackId: "gemini-3-flash-preview",
  },
];

const PROXY_CONNECT_TIMEOUT_MS = 2000;
const PRIMARY_WITH_FALLBACK_TIMEOUT_MS = 7500;
const UPSTREAM_REQUEST_TIMEOUT_MS = 14_000;
const RETRYABLE_STATUS_CODES = new Set([404, 408, 429, 500, 502, 503, 504]);

const DEFAULT_RANK_LABELS = ["首推下一步", "备选追问", "备选动作", "备选收束"];

const SCENE_ENUM = [
  "answer_choice",
  "next_unfinished_step",
  "verify_or_probe",
  "trim_or_redirect",
  "wrap_up",
  "draft_expand",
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

        // 阶段 2：隧道已建通，进入上游 TLS + Gemini 生成响应计时（失败不二次直连干等）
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

async function postGeminiJson(
  endpoint,
  apiKey,
  payloadObj,
  { upstreamTimeoutMs = UPSTREAM_REQUEST_TIMEOUT_MS } = {}
) {
  const targetUrl = new URL(endpoint);
  const bodyStr = JSON.stringify(payloadObj);
  const headers = {
    "Content-Type": "application/json",
    "x-goog-api-key": apiKey,
  };

  const proxyUrl = resolveOutboundProxyUrl(targetUrl.hostname);
  if (proxyUrl) {
    try {
      return await sendHttpsViaConnectProxy(targetUrl, proxyUrl, headers, bodyStr, {
        connectTimeoutMs: PROXY_CONNECT_TIMEOUT_MS,
        upstreamTimeoutMs,
      });
    } catch (err) {
      // 仅在代理连接/CONNECT 握手阶段失败时回退直连；上游请求超时直接抛出避免双倍干等
      if (err?.stage !== "proxy_connect") {
        throw err;
      }
    }
  }
  return await sendHttpsDirect(targetUrl, headers, bodyStr, upstreamTimeoutMs);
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
    throw new Error(`模型返回的有效不重复候选句不足 3 条（实际 ${normalized.length} 条）`);
  }

  return normalized;
}

function stripLegacyFixedSlots(personaPrompt) {
  return String(personaPrompt ?? "")
    .replace(/##\s*每次必须输出的\s*3\s*条候选句结构[\s\S]*?(?=\n##\s|$)/g, "")
    .trim();
}

function buildModelCascade(requestedModel) {
  const model = String(requestedModel || "").trim() || GEMINI_MODEL;
  let list;
  if (model === "gemini-helium") {
    list = ["gemini-helium", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite-preview"];
  } else if (model === "gemini-3.5-flash-lite") {
    list = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite-preview"];
  } else if (
    model === "gemini-3.1-flash-lite-preview" ||
    model === "gemini-3.1-flash-lite"
  ) {
    list = [model, "gemini-3.5-flash-lite"];
  } else {
    list = [model, "gemini-3.1-flash-lite-preview"];
  }
  return [...new Set(list.filter(Boolean))];
}

function formatFriendlyGeminiError(statusCode, rawBody, apiKey) {
  if (statusCode === 503) {
    return "Gemini 当前模型高峰繁忙 (503)，已重试备用模型仍繁忙，请稍后点「换一批」再试。";
  }
  if (statusCode === 429) {
    return "Gemini 请求过于频繁或配额达上限 (429)，请稍等片刻再点「换一批」。";
  }
  if (statusCode === 401 || statusCode === 403) {
    return `GEMINI_API_KEY 无效或无访问权限 (${statusCode})，请检查环境变量配置。`;
  }
  if (statusCode === 404) {
    return "所选模型当前不可用 (404)，请在顶栏切换至 Flash-Lite 重试。";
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
 * 调用选定的 Gemini 模型 (v1beta) 生成 3~4 条按概率排序的场景自适应候选下一句（或按草稿关键词扩写）
 */
export async function predictNextSentences({
  conversationId,
  brainDir = DEFAULT_BRAIN_DIR,
  personaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  defaultPersonaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  model = "",
  draftHint = "",
  quickPhrases = [],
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
  personaPrompt = stripLegacyFixedSlots(personaPrompt);

  const requestedModel = String(model || "").trim() || GEMINI_MODEL;
  const trimmedDraft = String(draftHint || "").trim().slice(0, 240);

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
  const cacheKey = `${conversationId}:${anchorStep}:${Math.trunc(personaMtimeMs)}:${requestedModel}`;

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

  let taskDirective;
  if (trimmedDraft) {
    sections.push(`<draft_hint>\n${trimmedDraft}\n</draft_hint>`);
    taskDirective =
      `【草稿扩写模式】：我正在输入框写了半截关键词或草稿 <draft_hint>。\n` +
      `请结合 <recent_dialogue> 上下文与我的真实口吻（参考 <user_real_style_samples>），把 <draft_hint> 扩写成 **4 条**可以直接发送的完整短句（按最贴合我原意从高到低排序，第 1 条最直给，第 2–4 条给出不同侧重点如要证据/收束范围/直接拍板）。\n` +
      `scene 固定输出 "draft_expand"；每条 tag 用 2–6 个中文字标注角度（如"直白扩写""追问验证""收束范围"）。`;
  } else {
    const refreshDirective = forceRefresh
      ? `\n（主动点击了「换一批」序号 ${Date.now() % 10000}：请换一组更犀利、切入点不同的具体短句，避免重复常规套话。）`
      : "";
    taskDirective =
      `请像 Claude Code 的 Prompt Suggestion 一样，只做一件事：紧扣最后一轮对话，判断我（用户）**此刻最可能敲进输入框发给 AI 的 4 句话**，按真实发生概率从高到低排序（第 1 条必须通过测试：“我刚想敲这句！”）。\n` +
      `规则：\n` +
      `1. 先判断 scene（五选一）：answer_choice（AI 刚提了选项或提问，直接点名具体方案名，绝不说“选1/方案A”）、next_unfinished_step（<initial_goal> 或刚才请求还有未做完的步骤）、verify_or_probe（刚改完代码或给了结论，需要跑验证或追问未经证实的假设）、trim_or_redirect（方案过度设计或答偏了）、wrap_up（已验证收尾，提交或推进下一步）。\n` +
      `2. 严禁重复 <quick_keypad_phrases> 里已经放在底部键盘上的泛泛万金油（如单写“继续”“review一下”），必须点名本轮对话里的具体文件、模块、选项、命令或现象！\n` +
      `3. 严禁 AI 腔、礼貌客套（“好的谢谢/辛苦了”）、无意义夸奖（“干得漂亮”）、编号/加粗/换行；每条中文控制在 **4～26 个字**（英文 2～14 词），像真人顺手敲出来的一句话。\n` +
      `4. 严格匹配我的真实语速、直白度与语言（中文对话出中文，英文对话出英文），参考 <user_real_style_samples> 的节奏但绝不照搬无关旧话题。\n` +
      `5. 每条附一个 2–6 字短 tag（例如："直接拍板""追问证据""收束范围""验证边界""收尾提交"），4 条角度要明显错开。` +
      refreshDirective;
  }

  const userPrompt = `${sections.join("\n\n")}\n\n${taskDirective}`;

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
      temperature: forceRefresh ? 0.72 : 0.35,
      maxOutputTokens: 640,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          scene: {
            type: "STRING",
            enum: SCENE_ENUM,
          },
          candidates: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                tag: {
                  type: "STRING",
                },
                text: {
                  type: "STRING",
                },
              },
              required: ["tag", "text"],
            },
          },
        },
        required: ["scene", "candidates"],
      },
    },
  };

  const cascade = buildModelCascade(requestedModel);
  let usedModel = cascade[0];
  let firstFailReason = "";
  let httpRes = null;
  let lastError = null;

  for (let i = 0; i < cascade.length; i++) {
    const candidateModel = cascade[i];
    const hasMore = i < cascade.length - 1;
    const attemptTimeoutMs = hasMore
      ? PRIMARY_WITH_FALLBACK_TIMEOUT_MS
      : UPSTREAM_REQUEST_TIMEOUT_MS;

    const attemptBody =
      candidateModel === "gemini-helium"
        ? {
            ...requestBody,
            generationConfig: {
              ...requestBody.generationConfig,
              thinkingConfig: { thinkingLevel: "MINIMAL" },
            },
          }
        : requestBody;

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${candidateModel}:generateContent`;
    usedModel = candidateModel;

    try {
      const res = customTransport
        ? await customTransport(endpoint, attemptBody, candidateModel)
        : await postGeminiJson(endpoint, apiKey, attemptBody, {
            upstreamTimeoutMs: attemptTimeoutMs,
          });
      httpRes = res;
      lastError = null;

      if (res.statusCode === 200) {
        break;
      }

      if (hasMore && RETRYABLE_STATUS_CODES.has(res.statusCode)) {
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
  const scene =
    typeof parsedOutput?.scene === "string" && SCENE_ENUM.includes(parsedOutput.scene)
      ? parsedOutput.scene
      : trimmedDraft
        ? "draft_expand"
        : "next_unfinished_step";

  const fallbackUsed = usedModel !== requestedModel;
  const result = {
    conversationId,
    requestedModel,
    model: usedModel,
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
