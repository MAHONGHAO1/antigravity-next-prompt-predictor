import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PLUGIN_DATA_PERSONA_PATH,
  PROJECT_ROOT,
} from "./persona.mjs";

export const DEFAULT_STYLE_MEMORY_PATH = path.join(
  path.dirname(DEFAULT_PLUGIN_DATA_PERSONA_PATH),
  "style_memory.jsonl"
);

export const MAX_MEMORY_ENTRIES = 60;
const EXPLICIT_TO_PASSIVE_MERGE_WINDOW_MS = 30 * 60 * 1000;
let atomicTmpSeq = 0;

/**
 * 解析本机私有自学习记忆文件路径（${PLUGIN_DATA}/style_memory.jsonl）
 */
export function resolveMemoryPath({
  memoryArg = "",
  prefsPath = "",
  personaPath = "",
} = {}) {
  const envOverride = (process.env.PREDICTOR_MEMORY_PATH || "").trim();
  if (envOverride) {
    return path.resolve(envOverride);
  }

  const trimmedArg = String(memoryArg || "").trim();
  if (trimmedArg && !trimmedArg.includes("${")) {
    return path.resolve(trimmedArg);
  }

  if (prefsPath) {
    return path.join(path.dirname(path.resolve(prefsPath)), "style_memory.jsonl");
  }

  if (personaPath) {
    const resolvedPersona = path.resolve(personaPath);
    const repoConfigDir = path.resolve(PROJECT_ROOT, "config");
    if (!resolvedPersona.startsWith(repoConfigDir)) {
      return path.join(path.dirname(resolvedPersona), "style_memory.jsonl");
    }
  }

  return DEFAULT_STYLE_MEMORY_PATH;
}

function scrubInlineSecrets(input) {
  let out = String(input ?? "");
  out = out.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_KEY]");
  out = out.replace(/AQ\.[0-9A-Za-z_.-]{16,}/g, "[REDACTED_KEY]");
  out = out.replace(/([?&]key=)[^&\s"']+/gi, "$1[REDACTED]");
  out = out.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[REDACTED]@");
  out = out.replace(
    /(proxy-authorization|authorization|x-goog-api-key|x-antigravity-csrf-token|x-codeium-csrf-token)\s*[:=]\s*(?:Basic\s+|Bearer\s+)?[^\s,"']+/gi,
    "$1: [REDACTED]"
  );
  return out;
}

function cleanMemoryField(text, maxChars = 260) {
  const scrubbed = scrubInlineSecrets(text)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!scrubbed) return "";
  return scrubbed.length > maxChars
    ? `${scrubbed.slice(0, maxChars - 1).trimEnd()}…`
    : scrubbed;
}

function extractBigrams(text) {
  const normalized = String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  const grams = new Set();
  if (!normalized) return grams;

  for (const token of normalized.split(/\s+/)) {
    if (token.length >= 2 && /^[a-z0-9]+$/.test(token)) {
      grams.add(token);
    }
    const chars = [...token];
    for (let i = 0; i < chars.length - 1; i++) {
      grams.add(chars[i] + chars[i + 1]);
    }
  }
  return grams;
}

export function computeTextSimilarity(a, b) {
  const cleanA = String(a ?? "").trim().toLowerCase();
  const cleanB = String(b ?? "").trim().toLowerCase();
  if (!cleanA || !cleanB) return 0;
  if (cleanA === cleanB) return 1;
  const setA = extractBigrams(cleanA);
  const setB = extractBigrams(cleanB);
  if (setA.size === 0 || setB.size === 0) return 0;
  let overlap = 0;
  for (const g of setA) {
    if (setB.has(g)) overlap += 1;
  }
  return overlap / (setA.size + setB.size - overlap);
}

/**
 * 过滤明显不适合沉淀为对话风格记忆的内容（纯超长日志、代码转储、URL 粘贴）
 */
function isGoodMemoryReply(text) {
  const s = String(text ?? "").trim();
  if (s.length < 2 || s.length > 320) return false;
  if (s.includes("```")) return false;
  if (/^https?:\/\/\S+$/i.test(s)) return false;
  if (/^(?:PS\s|Traceback|Error:|at\s+\S+\s+\()/i.test(s)) return false;
  return true;
}

export function loadStyleMemory(memoryPath = DEFAULT_STYLE_MEMORY_PATH) {
  if (!memoryPath || !fs.existsSync(memoryPath)) return [];
  try {
    const raw = fs.readFileSync(memoryPath, "utf8");
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed.userReply === "string" && parsed.userReply.trim()) {
          entries.push(parsed);
        }
      } catch {
        // 忽略损坏单行
      }
    }
    return entries;
  } catch {
    return [];
  }
}

export function getStyleMemoryMtimeMs(memoryPath = DEFAULT_STYLE_MEMORY_PATH) {
  if (!memoryPath) return 0;
  try {
    return fs.statSync(memoryPath).mtimeMs || 0;
  } catch {
    return 0;
  }
}

function writeMemoryEntriesAtomic(memoryPath, entries) {
  const dir = path.dirname(memoryPath);
  fs.mkdirSync(dir, { recursive: true });
  const content =
    entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length ? "\n" : "");
  const tmpPath = path.join(
    dir,
    `.style_memory.${process.pid}.${Date.now()}.${++atomicTmpSeq}.tmp`
  );
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, memoryPath);
}

/**
 * 写入一条真实用户决策记忆（按 convId+stepIndex 或近期重复内容自动去重，滚动保留最近 60 条）
 */
export function recordStyleMemory(
  memoryPath = DEFAULT_STYLE_MEMORY_PATH,
  {
    conversationId = "",
    stepIndex = null,
    outcome = "self_written",
    aiHook = "",
    userReply = "",
    predictedTop1 = "",
    scene = "",
  } = {}
) {
  if (!memoryPath) return { recorded: false, stats: computeMemoryStats(memoryPath) };
  const cleanReply = cleanMemoryField(userReply, 260);
  if (!isGoodMemoryReply(cleanReply)) {
    return { recorded: false, stats: computeMemoryStats(memoryPath) };
  }

  const validOutcome =
    outcome === "exact_hit" || outcome === "edited_hit"
      ? outcome
      : "self_written";

  const existing = loadStyleMemory(memoryPath);
  const cleanConvId = String(conversationId || "").trim();
  const normalizedStep = typeof stepIndex === "number" ? stepIndex : null;

  // 防止同一会话同一 step 或显式侧边栏发送(stepIndex=null)与长任务结束后的被动观测重复记账
  const duplicateIdx = existing.findIndex((item) => {
    if (
      cleanConvId &&
      normalizedStep !== null &&
      item.convId === cleanConvId &&
      item.stepIndex === normalizedStep
    ) {
      return true;
    }
    if (
      cleanConvId &&
      item.convId === cleanConvId &&
      item.userReply === cleanReply
    ) {
      const ageMs = Date.now() - Date.parse(item.ts || 0);
      const isPendingStepMerge =
        (item.stepIndex === null && normalizedStep !== null) ||
        (item.stepIndex !== null && normalizedStep === null);
      if (
        (isPendingStepMerge && ageMs < EXPLICIT_TO_PASSIVE_MERGE_WINDOW_MS) ||
        ageMs < 90_000
      ) {
        return true;
      }
    }
    return false;
  });

  const entry = {
    ts: new Date().toISOString(),
    convId: cleanConvId,
    stepIndex: normalizedStep,
    outcome: validOutcome,
    aiHook: cleanMemoryField(aiHook, 200),
    userReply: cleanReply,
    predictedTop1: cleanMemoryField(predictedTop1, 140),
    scene: String(scene || "").trim(),
  };

  if (duplicateIdx >= 0) {
    // 若已有记录是粗粒度被动观测，允许被更精确的 exact_hit/edited_hit 覆盖，且保留 stepIndex
    const prev = existing[duplicateIdx];
    const rankWeight = { self_written: 1, edited_hit: 2, exact_hit: 3 };
    const merged = {
      ...prev,
      stepIndex: prev.stepIndex ?? entry.stepIndex,
      aiHook: prev.aiHook || entry.aiHook,
      predictedTop1: prev.predictedTop1 || entry.predictedTop1,
      scene: prev.scene || entry.scene,
      outcome:
        (rankWeight[entry.outcome] || 1) >= (rankWeight[prev.outcome] || 1)
          ? entry.outcome
          : prev.outcome,
    };
    existing[duplicateIdx] = merged;
    writeMemoryEntriesAtomic(memoryPath, existing.slice(-MAX_MEMORY_ENTRIES));
    return { recorded: false, merged: true, stats: computeMemoryStats(memoryPath) };
  }

  const next = [...existing, entry].slice(-MAX_MEMORY_ENTRIES);
  writeMemoryEntriesAtomic(memoryPath, next);
  return { recorded: true, entry, stats: computeMemoryStats(memoryPath) };
}

/**
 * 评估一次真实发出文本相对于预测候选的命中类型（exact_hit / edited_hit / self_written）
 */
export function classifyOutcomeAgainstCandidates(userReply, candidates = []) {
  const clean = String(userReply ?? "").trim();
  if (!clean || !Array.isArray(candidates) || candidates.length === 0) {
    return { outcome: "self_written", matchedIndex: -1 };
  }

  const lower = clean.toLowerCase();
  for (let i = 0; i < candidates.length; i++) {
    const cText = String(candidates[i]?.text ?? "").trim();
    if (cText && cText.toLowerCase() === lower) {
      return { outcome: "exact_hit", matchedIndex: i };
    }
  }

  let bestIdx = -1;
  let bestSim = 0;
  for (let i = 0; i < candidates.length; i++) {
    const sim = computeTextSimilarity(clean, candidates[i]?.text || "");
    if (sim > bestSim) {
      bestSim = sim;
      bestIdx = i;
    }
  }
  if (bestSim >= 0.45) {
    return { outcome: "edited_hit", matchedIndex: bestIdx };
  }
  return { outcome: "self_written", matchedIndex: -1 };
}

/**
 * 按与当前 <ai_closing_hook> 的相似度 + 纠偏权重 + 时间新鲜度，召回最贴切的真实历史 Few-Shot 样例
 */
export function retrieveRelevantMemory(
  memoryPath = DEFAULT_STYLE_MEMORY_PATH,
  { aiHook = "", currentContext = "", limit = 4 } = {}
) {
  const entries = loadStyleMemory(memoryPath);
  if (entries.length === 0 || limit <= 0) return [];

  const query = `${aiHook || ""} ${currentContext || ""}`.trim();
  const hookQuery = String(aiHook || currentContext || "").trim();
  const scored = entries.map((entry, idx) => {
    const recency = (idx + 1) / entries.length; // 0..1 越新越高
    const hookSim =
      hookQuery && entry.aiHook
        ? computeTextSimilarity(hookQuery, entry.aiHook)
        : 0;
    const fullSim = query
      ? computeTextSimilarity(query, `${entry.aiHook || ""} ${entry.userReply || ""}`)
      : 0;
    // 语义场景相似度主导；无强匹配时按纠偏权重与时间新鲜度兜底
    const outcomeBonus =
      entry.outcome === "edited_hit"
        ? 0.08
        : entry.outcome === "self_written"
          ? 0.06
          : 0.03;
    const lengthBonus =
      entry.userReply.length >= 12 && entry.userReply.length <= 180 ? 0.02 : 0;
    const score =
      hookSim * 0.72 + fullSim * 0.28 + recency * 0.1 + outcomeBonus + lengthBonus;
    return { entry, score };
  });

  scored.sort((a, b) => b.score - a.score);

  const picked = [];
  const seenReplies = new Set();
  for (const item of scored) {
    const key = item.entry.userReply.toLowerCase();
    if (seenReplies.has(key)) continue;
    seenReplies.add(key);
    picked.push(item.entry);
    if (picked.length >= limit) break;
  }
  return picked;
}

/**
 * 计算本地近 N 轮预测命中率统计（纯本地，不上传）
 */
export function computeMemoryStats(
  memoryPath = DEFAULT_STYLE_MEMORY_PATH,
  recentWindow = 20
) {
  const entries = loadStyleMemory(memoryPath);
  const recent = entries.slice(-recentWindow);
  let exactHits = 0;
  let editedHits = 0;
  for (const e of recent) {
    if (e.outcome === "exact_hit") exactHits += 1;
    else if (e.outcome === "edited_hit") editedHits += 1;
  }
  const recentCount = recent.length;
  const hitRatePct =
    recentCount > 0
      ? Math.round(((exactHits + editedHits) / recentCount) * 100)
      : 0;
  return {
    total: entries.length,
    recentCount,
    exactHits,
    editedHits,
    hitRatePct,
  };
}
