import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PLUGIN_DATA_PERSONA_PATH,
  PROJECT_ROOT,
  isPathInsideDir,
  resolveDataDirEnv,
} from "./persona.mjs";

export const DEFAULT_STYLE_MEMORY_PATH = path.join(
  path.dirname(DEFAULT_PLUGIN_DATA_PERSONA_PATH),
  "style_memory.jsonl"
);

export const MAX_MEMORY_ENTRIES = 60;
export const MAX_PINNED_ENTRIES = 12;
const EXPLICIT_TO_PASSIVE_MERGE_WINDOW_MS = 30 * 60 * 1000;
let atomicTmpSeq = 0;

const styleMemoryCache = new Map();
const MAX_MEMORY_CACHE_ENTRIES = 16;

function cloneMemoryEntries(entries) {
  return entries.map((e) => ({
    ...e,
    domains: Array.isArray(e.domains) ? [...e.domains] : [],
  }));
}

function setStyleMemoryCache(resolvedPath, entry) {
  if (styleMemoryCache.has(resolvedPath)) {
    styleMemoryCache.delete(resolvedPath);
  } else if (styleMemoryCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
    const oldest = styleMemoryCache.keys().next().value;
    if (oldest !== undefined) styleMemoryCache.delete(oldest);
  }
  styleMemoryCache.set(resolvedPath, entry);
}

// 高频中英概念同义词表（零外部网络延迟，解决中文同义改写 2-gram 召回盲区）
const CONCEPT_SYNONYM_GROUPS = [
  {
    id: "plain_human",
    terms: ["说人话", "别堆术语", "直白", "通俗", "ai味", "ai 味", "拗口", "机器腔", "烧脑", "自然"],
  },
  {
    id: "verify_evidence",
    terms: ["实测", "测试", "单测", "贴日志", "贴输出", "证据", "跑一遍", "验证", "复现", "pass"],
  },
  {
    id: "benchmark_bar",
    terms: ["对标", "标杆", "高星", "业内", "最佳实践", "热门开源", "头部", "标准"],
  },
  {
    id: "ship_release",
    terms: ["提交", "commit", "合并", "merge", "pr", "发版", "release", "推送", "push", "分支"],
  },
  {
    id: "plan_gate",
    terms: ["plan", "先别动手", "先别改", "拍板", "边界", "风险", "只读", "追问", "方案"],
  },
  {
    id: "redo_fix",
    terms: ["重做", "重写", "重修", "撤回", "打回", "改一下", "漏洞", "误导", "根因"],
  },
  {
    id: "video_pacing",
    terms: ["节奏", "转场", "盲听", "口播", "完播", "割裂", "成片", "竖屏", "横屏", "审片"],
  },
  {
    id: "approve_go",
    terms: ["开工", "直接弄", "全套", "按推荐", "确认", "ok", "同意", "愿意", "开干"],
  },
];

/**
 * 解析本机私有自学习记忆文件路径（PREDICTOR_MEMORY_PATH > PREDICTOR_DATA_DIR/style_memory.jsonl > CLI --memory > ${PLUGIN_DATA}/style_memory.jsonl）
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

  const dataDir = resolveDataDirEnv();
  if (dataDir) {
    return path.join(dataDir, "style_memory.jsonl");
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
    if (!isPathInsideDir(resolvedPersona, repoConfigDir)) {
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

function deriveEntryId(entry) {
  if (typeof entry?.id === "string" && entry.id.trim()) {
    return entry.id.trim();
  }
  const seed = `${entry?.ts || ""}|${entry?.convId || ""}|${entry?.stepIndex ?? ""}|${entry?.userReply || ""}`;
  return `m_${crypto.createHash("sha1").update(seed).digest("hex").slice(0, 10)}`;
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

function extractConceptIds(text) {
  const lower = String(text ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ");
  const found = new Set();
  if (!lower) return found;
  for (const group of CONCEPT_SYNONYM_GROUPS) {
    if (group.terms.some((t) => lower.includes(t))) {
      found.add(group.id);
    }
  }
  return found;
}

function computeSetJaccard(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
  let overlap = 0;
  for (const item of setA) {
    if (setB.has(item)) overlap += 1;
  }
  return overlap / (setA.size + setB.size - overlap);
}

export function computeTextSimilarity(a, b) {
  const cleanA = String(a ?? "").trim().toLowerCase();
  const cleanB = String(b ?? "").trim().toLowerCase();
  if (!cleanA || !cleanB) return 0;
  if (cleanA === cleanB) return 1;
  return computeSetJaccard(extractBigrams(cleanA), extractBigrams(cleanB));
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
  if (!memoryPath) return [];
  const resolvedPath = path.resolve(memoryPath);
  let st;
  try {
    st = fs.statSync(resolvedPath);
  } catch {
    styleMemoryCache.delete(resolvedPath);
    return [];
  }

  const cached = styleMemoryCache.get(resolvedPath);
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs &&
    cached.size === st.size &&
    cached.ino === st.ino
  ) {
    return cloneMemoryEntries(cached.entries);
  }

  try {
    const raw = fs.readFileSync(resolvedPath, "utf8");
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed.userReply === "string" && parsed.userReply.trim()) {
          entries.push({
            ...parsed,
            id: deriveEntryId(parsed),
            pinned: Boolean(parsed.pinned),
            domains: Array.isArray(parsed.domains)
              ? parsed.domains.filter((d) => typeof d === "string" && d.trim())
              : [],
          });
        }
      } catch {
        // 忽略损坏单行
      }
    }
    setStyleMemoryCache(resolvedPath, {
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      ino: st.ino,
      entries,
    });
    return cloneMemoryEntries(entries);
  } catch {
    styleMemoryCache.delete(resolvedPath);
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

function pruneMemoryEntries(entries) {
  const pinned = entries.filter((e) => e.pinned).slice(-MAX_PINNED_ENTRIES);
  const pinnedIds = new Set(pinned.map((e) => e.id));
  const maxRegular = Math.max(10, MAX_MEMORY_ENTRIES - pinned.length);
  const regular = entries
    .filter((e) => !pinnedIds.has(e.id))
    .map((e) => (e.pinned ? { ...e, pinned: false } : e))
    .slice(-maxRegular);
  return [...pinned, ...regular].sort(
    (a, b) => Date.parse(a.ts || 0) - Date.parse(b.ts || 0)
  );
}

function writeMemoryEntriesAtomic(memoryPath, entries) {
  const resolvedPath = path.resolve(memoryPath);
  const dir = path.dirname(resolvedPath);
  fs.mkdirSync(dir, { recursive: true });
  const pruned = pruneMemoryEntries(entries);
  const content =
    pruned.map((e) => JSON.stringify(e)).join("\n") + (pruned.length ? "\n" : "");
  const tmpPath = path.join(
    dir,
    `.style_memory.${process.pid}.${Date.now()}.${++atomicTmpSeq}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, resolvedPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // 忽略临时文件清理失败
    }
    throw err;
  } finally {
    styleMemoryCache.delete(resolvedPath);
  }
}

/**
 * 写入一条真实用户决策记忆（钉选条目永不被滚动淘汰；按 convId+stepIndex 或 30min 合并窗口防重复）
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
    domains = [],
    pinned = false,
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
  const cleanDomains = Array.isArray(domains)
    ? domains.filter((d) => typeof d === "string" && d.trim() && d !== "general").slice(0, 3)
    : [];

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

  const ts = new Date().toISOString();
  const baseEntry = {
    ts,
    convId: cleanConvId,
    stepIndex: normalizedStep,
    outcome: validOutcome,
    aiHook: cleanMemoryField(aiHook, 200),
    userReply: cleanReply,
    predictedTop1: cleanMemoryField(predictedTop1, 140),
    scene: String(scene || "").trim(),
    domains: cleanDomains,
    pinned: Boolean(pinned),
  };
  const entry = { id: deriveEntryId(baseEntry), ...baseEntry };

  if (duplicateIdx >= 0) {
    const prev = existing[duplicateIdx];
    const rankWeight = { self_written: 1, edited_hit: 2, exact_hit: 3 };
    const merged = {
      ...prev,
      stepIndex: prev.stepIndex ?? entry.stepIndex,
      aiHook: prev.aiHook || entry.aiHook,
      predictedTop1: prev.predictedTop1 || entry.predictedTop1,
      scene: prev.scene || entry.scene,
      domains: prev.domains?.length ? prev.domains : entry.domains,
      pinned: Boolean(prev.pinned || entry.pinned),
      outcome:
        (rankWeight[entry.outcome] || 1) >= (rankWeight[prev.outcome] || 1)
          ? entry.outcome
          : prev.outcome,
    };
    existing[duplicateIdx] = merged;
    writeMemoryEntriesAtomic(memoryPath, existing);
    return { recorded: false, merged: true, entry: merged, stats: computeMemoryStats(memoryPath) };
  }

  writeMemoryEntriesAtomic(memoryPath, [...existing, entry]);
  return { recorded: true, entry, stats: computeMemoryStats(memoryPath) };
}

/**
 * 切换某条记忆的「📌 钉选黄金样例」状态
 */
export function togglePinStyleMemory(
  memoryPath = DEFAULT_STYLE_MEMORY_PATH,
  entryId = ""
) {
  const id = String(entryId || "").trim();
  if (!memoryPath || !id) {
    return { ok: false, entries: listStyleMemoryEntries(memoryPath), stats: computeMemoryStats(memoryPath) };
  }
  const existing = loadStyleMemory(memoryPath);
  const idx = existing.findIndex((e) => e.id === id);
  if (idx < 0) {
    return { ok: false, entries: listStyleMemoryEntries(memoryPath), stats: computeMemoryStats(memoryPath) };
  }
  const nextPinned = !existing[idx].pinned;
  if (nextPinned) {
    const pinnedCount = existing.filter((e) => e.pinned).length;
    if (pinnedCount >= MAX_PINNED_ENTRIES) {
      return {
        ok: false,
        error: `最多钉选 ${MAX_PINNED_ENTRIES} 条黄金样本，请先取消旧钉选`,
        entries: listStyleMemoryEntries(memoryPath),
        stats: computeMemoryStats(memoryPath),
      };
    }
  }
  existing[idx] = { ...existing[idx], pinned: nextPinned };
  writeMemoryEntriesAtomic(memoryPath, existing);
  return {
    ok: true,
    pinned: nextPinned,
    entries: listStyleMemoryEntries(memoryPath),
    stats: computeMemoryStats(memoryPath),
  };
}

/**
 * 删除一条噪音记忆
 */
export function deleteStyleMemory(
  memoryPath = DEFAULT_STYLE_MEMORY_PATH,
  entryId = ""
) {
  const id = String(entryId || "").trim();
  if (!memoryPath || !id) {
    return { ok: false, entries: listStyleMemoryEntries(memoryPath), stats: computeMemoryStats(memoryPath) };
  }
  const existing = loadStyleMemory(memoryPath);
  const next = existing.filter((e) => e.id !== id);
  if (next.length === existing.length) {
    return { ok: false, entries: listStyleMemoryEntries(memoryPath), stats: computeMemoryStats(memoryPath) };
  }
  writeMemoryEntriesAtomic(memoryPath, next);
  return {
    ok: true,
    entries: listStyleMemoryEntries(memoryPath),
    stats: computeMemoryStats(memoryPath),
  };
}

/**
 * 返回用于侧边栏记忆抽屉展示的列表（钉选置顶，其余按最新倒序）
 */
export function listStyleMemoryEntries(
  memoryPath = DEFAULT_STYLE_MEMORY_PATH,
  limit = 25
) {
  const all = loadStyleMemory(memoryPath);
  const pinned = all.filter((e) => e.pinned).reverse();
  const regular = all.filter((e) => !e.pinned).reverse();
  return [...pinned, ...regular].slice(0, limit).map((e) => ({
    id: e.id,
    ts: e.ts,
    outcome: e.outcome,
    pinned: Boolean(e.pinned),
    domains: e.domains || [],
    scene: e.scene || "",
    aiHook: e.aiHook || "",
    userReply: e.userReply,
  }));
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
 * 零延迟本地混合召回：
 * 结合 <ai_closing_hook> 2-gram 相似度 + 中文概念同义词组匹配 + 领域重叠 + 场景意图 + 钉选黄金样例高权
 */
export function retrieveRelevantMemory(
  memoryPath = DEFAULT_STYLE_MEMORY_PATH,
  { aiHook = "", currentContext = "", domains = [], scene = "", limit = 4 } = {}
) {
  const entries = loadStyleMemory(memoryPath);
  if (entries.length === 0 || limit <= 0) return [];

  const query = `${aiHook || ""} ${currentContext || ""}`.trim();
  const hookQuery = String(aiHook || currentContext || "").trim();
  const queryConcepts = extractConceptIds(query);
  const queryDomains = new Set(
    (Array.isArray(domains) ? domains : []).filter((d) => d && d !== "general")
  );

  const scored = entries.map((entry, idx) => {
    const recency = (idx + 1) / entries.length;
    const hookSim =
      hookQuery && entry.aiHook
        ? computeTextSimilarity(hookQuery, entry.aiHook)
        : 0;
    const fullSim = query
      ? computeTextSimilarity(query, `${entry.aiHook || ""} ${entry.userReply || ""}`)
      : 0;
    const entryConcepts = extractConceptIds(
      `${entry.aiHook || ""} ${entry.userReply || ""}`
    );
    const conceptSim = computeSetJaccard(queryConcepts, entryConcepts);

    const entryDomains = new Set(
      (entry.domains || []).filter((d) => d && d !== "general")
    );
    const domainSim = computeSetJaccard(queryDomains, entryDomains);
    const sceneBonus =
      scene && entry.scene && entry.scene === scene ? 0.08 : 0;

    const outcomeBonus =
      entry.outcome === "edited_hit"
        ? 0.06
        : entry.outcome === "self_written"
          ? 0.05
          : 0.03;
    const pinnedBonus = entry.pinned ? 0.18 : 0;

    const score =
      hookSim * 0.48 +
      fullSim * 0.2 +
      conceptSim * 0.24 +
      domainSim * 0.14 +
      sceneBonus +
      recency * 0.06 +
      outcomeBonus +
      pinnedBonus;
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
 * 筛选高信息密度样本用于画像自蒸馏（黄金钉选 > 用户改写 > 用户亲写 > 直接采纳 + 新近度）
 */
export function selectDistillationSamples(
  memoryPath = DEFAULT_STYLE_MEMORY_PATH,
  limit = 24
) {
  const entries = loadStyleMemory(memoryPath);
  if (entries.length === 0 || limit <= 0) return [];

  const maxCount = Math.max(1, Math.floor(Number(limit) || 24));
  const scored = entries.map((entry, idx) => {
    const recency = (idx + 1) / entries.length;
    const pinnedScore = entry.pinned ? 3 : 0;
    const outcomeScore =
      entry.outcome === "edited_hit"
        ? 2.5
        : entry.outcome === "self_written"
          ? 2
          : 1;
    return {
      entry,
      score: pinnedScore + outcomeScore + recency,
    };
  });

  scored.sort((a, b) => b.score - a.score);

  const picked = [];
  const seenReplies = new Set();
  for (const item of scored) {
    const key = String(item.entry.userReply || "").trim().toLowerCase();
    if (!key || seenReplies.has(key)) continue;
    seenReplies.add(key);
    picked.push(item.entry);
    if (picked.length >= maxCount) break;
  }
  return picked;
}

/**
 * 计算本地近 N 轮预测命中率统计及画像蒸馏就绪状态（纯本地，不上传）
 */
export function computeMemoryStats(
  memoryPath = DEFAULT_STYLE_MEMORY_PATH,
  recentWindow = 20,
  { lastDistilledAt = "" } = {}
) {
  const entries = loadStyleMemory(memoryPath);
  const recent = entries.slice(-recentWindow);
  const parsedDistillMs =
    typeof lastDistilledAt === "string" && lastDistilledAt.trim()
      ? Date.parse(lastDistilledAt.trim())
      : 0;
  const distillCutoffMs = Number.isFinite(parsedDistillMs)
    ? parsedDistillMs
    : 0;

  let exactHits = 0;
  let editedHits = 0;
  let pinnedCount = 0;
  let newSinceDistill = 0;
  for (const e of entries) {
    if (e.pinned) pinnedCount += 1;
    const entryMs =
      typeof e.ts === "string" && e.ts.trim() ? Date.parse(e.ts.trim()) : 0;
    const validEntryMs = Number.isFinite(entryMs) ? entryMs : 0;
    if (distillCutoffMs === 0 || validEntryMs > distillCutoffMs) {
      newSinceDistill += 1;
    }
  }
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
    pinnedCount,
    recentCount,
    exactHits,
    editedHits,
    hitRatePct,
    newSinceDistill,
    canDistill: entries.length >= 8,
    distillSuggested: entries.length >= 10 && newSinceDistill >= 8,
  };
}
