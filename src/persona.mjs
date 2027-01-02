import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, "..");
export const DEFAULT_TEMPLATE_PERSONA_PATH = path.join(
  PROJECT_ROOT,
  "config",
  "persona_prompt.md"
);
export const DEFAULT_PLUGIN_DATA_PERSONA_PATH = path.join(
  os.homedir(),
  ".gemini",
  "antigravity",
  "plugin_data",
  "next-prompt-predictor",
  "persona_prompt.md"
);

export const DISTILL_SECTION_HEADER = "## 自动提炼习惯规则（本地记忆蒸馏）";
export const MAX_DISTILLED_PERSONA_RULES = 12;

const personaCheckedCache = new Map();
const MAX_PERSONA_CACHE_ENTRIES = 16;
let atomicPersonaTmpSeq = 0;

function setPersonaCheckedCache(resolvedPath, entry) {
  if (personaCheckedCache.has(resolvedPath)) {
    personaCheckedCache.delete(resolvedPath);
  } else if (personaCheckedCache.size >= MAX_PERSONA_CACHE_ENTRIES) {
    const oldest = personaCheckedCache.keys().next().value;
    if (oldest !== undefined) personaCheckedCache.delete(oldest);
  }
  personaCheckedCache.set(resolvedPath, entry);
}

/**
 * 判断 childPath 是否位于 parentDir 目录之内（跨平台，Windows 下忽略盘符与路径大小写差异）
 */
export function isPathInsideDir(childPath, parentDir) {
  if (!childPath || !parentDir) return false;
  let resolvedChild = path.resolve(childPath);
  let resolvedParent = path.resolve(parentDir);
  if (process.platform === "win32") {
    resolvedChild = resolvedChild.toLowerCase();
    resolvedParent = resolvedParent.toLowerCase();
  }
  const rel = path.relative(resolvedParent, resolvedChild);
  if (!rel) return true;
  if (
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith("../") ||
    path.isAbsolute(rel)
  ) {
    return false;
  }
  return true;
}

/**
 * 解析统一同步数据目录环境变量 PREDICTOR_DATA_DIR（用于办公室/宿舍双机统一同步画像、偏好与自学习记忆）
 */
export function resolveDataDirEnv() {
  const dir = (process.env.PREDICTOR_DATA_DIR || "").trim();
  return dir ? path.resolve(dir) : "";
}

/**
 * 解析个人沟通画像路径与默认模板路径：
 * 优先级：环境变量 PREDICTOR_PERSONA_PATH > PREDICTOR_DATA_DIR/persona_prompt.md > CLI --persona 参数 > 默认模板路径
 */
export function resolvePersonaPaths({
  personaArg = "",
  defaultPersonaArg = "",
} = {}) {
  const defaultPersonaPath = defaultPersonaArg
    ? path.resolve(defaultPersonaArg)
    : DEFAULT_TEMPLATE_PERSONA_PATH;

  const envOverride = (process.env.PREDICTOR_PERSONA_PATH || "").trim();
  if (envOverride) {
    return {
      personaPath: path.resolve(envOverride),
      defaultPersonaPath,
    };
  }

  const dataDir = resolveDataDirEnv();
  if (dataDir) {
    return {
      personaPath: path.join(dataDir, "persona_prompt.md"),
      defaultPersonaPath,
    };
  }

  const trimmedArg = String(personaArg || "").trim();
  // 若宿主未展开 ${PLUGIN_DATA} 占位符，自动回退到标准插件数据目录
  if (trimmedArg && !trimmedArg.includes("${")) {
    return {
      personaPath: path.resolve(trimmedArg),
      defaultPersonaPath,
    };
  }

  return {
    personaPath: trimmedArg.includes("${PLUGIN_DATA}")
      ? DEFAULT_PLUGIN_DATA_PERSONA_PATH
      : defaultPersonaPath,
    defaultPersonaPath,
  };
}

function isUntouchedLegacyV020Persona(text) {
  if (typeof text !== "string") return false;
  if (text.includes("v0.3") || text.includes("v0.4")) return false;
  const len = text.trim().length;
  if (len < 1100 || len > 1600) return false;
  return (
    text.includes("# 个人沟通画像（Antigravity 下一句预测）") &&
    text.includes("## 每次必须输出的 3 条候选句结构") &&
    text.includes("1. `confirm_advance`（确认 / 推进下一步）：") &&
    text.includes("口吻参考（只学节奏与劲道，别照抄无关业务词）")
  );
}

function isUntouchedLegacyV030Persona(text) {
  if (typeof text !== "string") return false;
  if (text.includes("v0.4")) return false;
  const len = text.trim().length;
  if (len < 550 || len > 1300) return false;
  return (
    text.includes("# 个人沟通画像（Antigravity 下一句预测 · v0.3.0）") &&
    text.includes("中文通常 **4～26 个字**") &&
    text.includes("能 6 个字说完，绝不凑成 30 个字。")
  );
}

function isUntouchedLegacyV041Persona(text) {
  if (typeof text !== "string") return false;
  if (text.includes("v0.5")) return false;
  const len = text.trim().length;
  if (len < 1000 || len > 1550) return false;
  return (
    (text.includes("# 提示词专家画像（Antigravity 下一句预测 · v0.4.1）") ||
      text.includes("# 提示词专家画像（Antigravity 下一句预测 · v0.4.4）")) &&
    text.includes(
      "只修 `src/gemini.mjs` 的代理超时监听，不改外部导出；修完跑通离线单测并贴通过日志。"
    )
  );
}

/**
 * 首次运行时将默认模板复制至用户持久化路径（用户已自定义则绝不覆盖；仅对未改动的旧版默认模板自动升级至 v0.5.0）
 */
export function ensurePersonaFile(
  targetPath,
  templatePath = DEFAULT_TEMPLATE_PERSONA_PATH
) {
  if (!targetPath) return templatePath;

  const resolvedTarget = path.resolve(targetPath);
  const resolvedTemplateArg = path.resolve(
    templatePath || DEFAULT_TEMPLATE_PERSONA_PATH
  );

  let targetStat = null;
  try {
    targetStat = fs.statSync(resolvedTarget);
  } catch {
    personaCheckedCache.delete(resolvedTarget);
    targetStat = null;
  }

  if (targetStat) {
    const cached = personaCheckedCache.get(resolvedTarget);
    if (
      cached &&
      cached.mtimeMs === targetStat.mtimeMs &&
      cached.ctimeMs === targetStat.ctimeMs &&
      cached.size === targetStat.size &&
      cached.ino === targetStat.ino &&
      cached.templatePath === resolvedTemplateArg
    ) {
      return targetPath;
    }

    const fallback =
      templatePath && fs.existsSync(templatePath)
        ? templatePath
        : DEFAULT_TEMPLATE_PERSONA_PATH;
    const resolvedFallback = fallback ? path.resolve(fallback) : "";

    if (
      fallback &&
      fs.existsSync(fallback) &&
      resolvedTarget !== resolvedFallback
    ) {
      try {
        const existing = fs.readFileSync(resolvedTarget, "utf8");
        if (
          isUntouchedLegacyV020Persona(existing) ||
          isUntouchedLegacyV030Persona(existing) ||
          isUntouchedLegacyV041Persona(existing)
        ) {
          fs.copyFileSync(fallback, resolvedTarget);
          const upgradedStat = fs.statSync(resolvedTarget);
          setPersonaCheckedCache(resolvedTarget, {
            mtimeMs: upgradedStat.mtimeMs,
            ctimeMs: upgradedStat.ctimeMs,
            size: upgradedStat.size,
            ino: upgradedStat.ino,
            templatePath: resolvedTemplateArg,
          });
        } else {
          setPersonaCheckedCache(resolvedTarget, {
            mtimeMs: targetStat.mtimeMs,
            ctimeMs: targetStat.ctimeMs,
            size: targetStat.size,
            ino: targetStat.ino,
            templatePath: resolvedTemplateArg,
          });
        }
      } catch {
        personaCheckedCache.delete(resolvedTarget);
        // 读取或升级失败时保持现有文件不动
      }
    } else {
      setPersonaCheckedCache(resolvedTarget, {
        mtimeMs: targetStat.mtimeMs,
        ctimeMs: targetStat.ctimeMs,
        size: targetStat.size,
        ino: targetStat.ino,
        templatePath: resolvedTemplateArg,
      });
    }
    return targetPath;
  }

  const fallback =
    templatePath && fs.existsSync(templatePath)
      ? templatePath
      : DEFAULT_TEMPLATE_PERSONA_PATH;

  if (
    fallback &&
    fs.existsSync(fallback) &&
    resolvedTarget !== path.resolve(fallback)
  ) {
    try {
      fs.mkdirSync(path.dirname(resolvedTarget), { recursive: true });
      fs.copyFileSync(fallback, resolvedTarget);
      const copiedStat = fs.statSync(resolvedTarget);
      setPersonaCheckedCache(resolvedTarget, {
        mtimeMs: copiedStat.mtimeMs,
        ctimeMs: copiedStat.ctimeMs,
        size: copiedStat.size,
        ino: copiedStat.ino,
        templatePath: resolvedTemplateArg,
      });
      return targetPath;
    } catch {
      return fallback;
    }
  }
  return fs.existsSync(fallback) ? fallback : targetPath;
}

function scrubInlinePersonaSecrets(input) {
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

function cleanSinglePersonaRule(rawRule) {
  const rawText =
    typeof rawRule === "string"
      ? rawRule
      : typeof rawRule?.rule === "string"
        ? rawRule.rule
        : "";
  let clean = scrubInlinePersonaSecrets(rawText)
    .replace(/\r?\n+/g, " ")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\s*(?:[-*•]+|\d+[.、)）])\s*/, "")
    .replace(/^["'“”「」]+|["'“”「」]+$/g, "")
    .trim();
  if (clean.length < 4) return "";
  if (clean.length > 120) {
    clean = clean.slice(0, 120).trimEnd();
  }
  return clean;
}

function normalizeLineForPersonaCompare(line) {
  return String(line ?? "")
    .replace(/^\s*(?:#{1,6}\s*|[-*•]+\s*|\d+[.、)）]\s*)/, "")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPersonaBigrams(text) {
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

function computePersonaBigramJaccard(a, b) {
  const cleanA = String(a ?? "").trim().toLowerCase();
  const cleanB = String(b ?? "").trim().toLowerCase();
  if (!cleanA || !cleanB) return 0;
  if (cleanA === cleanB) return 1;
  const setA = extractPersonaBigrams(cleanA);
  const setB = extractPersonaBigrams(cleanB);
  if (setA.size === 0 || setB.size === 0) return 0;
  let overlap = 0;
  for (const item of setA) {
    if (setB.has(item)) overlap += 1;
  }
  return overlap / (setA.size + setB.size - overlap);
}

function isDuplicateOfPersonaLines(candidateText, normalizedLines, threshold = 0.72) {
  const normCandidate = normalizeLineForPersonaCompare(candidateText);
  if (!normCandidate) return true;
  const lowerCandidate = normCandidate.toLowerCase();
  for (const line of normalizedLines) {
    if (!line) continue;
    if (line.toLowerCase() === lowerCandidate) return true;
    if (computePersonaBigramJaccard(normCandidate, line) >= threshold) {
      return true;
    }
  }
  return false;
}

/**
 * 过滤掉与既有 persona 文本（或同批次内部）重复的新蒸馏规则（2-gram Jaccard >= threshold）
 */
export function filterNovelPersonaRules(
  personaText = "",
  candidateRules = [],
  threshold = 0.72
) {
  const existingLines = String(personaText ?? "")
    .split(/\r?\n/)
    .map(normalizeLineForPersonaCompare)
    .filter((l) => l.length >= 4);

  const accepted = [];
  const comparisonPool = [...existingLines];

  for (const item of Array.isArray(candidateRules) ? candidateRules : []) {
    const cleanedRule = cleanSinglePersonaRule(item);
    if (!cleanedRule) continue;
    if (isDuplicateOfPersonaLines(cleanedRule, comparisonPool, threshold)) {
      continue;
    }
    comparisonPool.push(cleanedRule);
    if (typeof item === "string") {
      accepted.push(cleanedRule);
    } else if (item && typeof item === "object") {
      accepted.push({ ...item, rule: cleanedRule });
    }
  }
  return accepted;
}

function splitLinesWithEol(text) {
  if (!text) return [];
  const rawTokens = text.match(/[^\r\n]*(?:\r\n|\n|$)/g) || [];
  if (rawTokens.length > 0 && rawTokens[rawTokens.length - 1] === "") {
    rawTokens.pop();
  }
  return rawTokens.map((raw) => {
    const eol = raw.endsWith("\r\n") ? "\r\n" : raw.endsWith("\n") ? "\n" : "";
    return {
      raw,
      text: eol ? raw.slice(0, -eol.length) : raw,
      eol,
    };
  });
}

function findDistillSectionRange(lines) {
  const headerIdx = lines.findIndex(
    (line) => line.trim() === DISTILL_SECTION_HEADER
  );
  if (headerIdx < 0) {
    return { headerIdx: -1, sectionEnd: -1 };
  }
  let sectionEnd = lines.length;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    if (/^#{1,6}\s/.test(lines[i])) {
      sectionEnd = i;
      break;
    }
  }
  return { headerIdx, sectionEnd };
}

function extractDistilledRuleEntries(lines) {
  const { headerIdx, sectionEnd } = findDistillSectionRange(lines);
  if (headerIdx < 0) {
    return { headerIdx: -1, sectionEnd: -1, entries: [] };
  }
  const entries = [];
  const seenBaseIds = new Map();
  for (let i = headerIdx + 1; i < sectionEnd; i++) {
    const match = lines[i].match(/^\s*-\s+(.+?)\s*$/);
    if (!match) continue;
    const text = match[1].trim();
    if (!text) continue;
    const norm = normalizeLineForPersonaCompare(text);
    const baseId = `pr_${crypto.createHash("sha1").update(norm).digest("hex").slice(0, 8)}`;
    const seenCount = (seenBaseIds.get(baseId) || 0) + 1;
    seenBaseIds.set(baseId, seenCount);
    const id = seenCount === 1 ? baseId : `${baseId}_${seenCount}`;
    entries.push({ id, text, lineIndex: i });
  }
  return { headerIdx, sectionEnd, entries };
}

function writePersonaFileAtomic(resolvedTarget, nextContent) {
  const dir = path.dirname(resolvedTarget);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.persona_prompt.${process.pid}.${Date.now()}.${++atomicPersonaTmpSeq}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, nextContent, "utf8");
    fs.renameSync(tmpPath, resolvedTarget);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // 忽略临时文件清理失败
    }
    throw err;
  } finally {
    personaCheckedCache.delete(resolvedTarget);
  }
}

/**
 * 为画像蒸馏构造防截断上下文：始终完整保留末尾专属蒸馏小节，超长时仅头尾截断非蒸馏手写正文（70% 头 + 30% 尾）
 */
export function buildPersonaContextForDistill(
  personaText = "",
  maxTotalChars = 4200
) {
  const raw = String(personaText ?? "").trim();
  const budget = Math.max(400, Math.floor(Number(maxTotalChars) || 4200));
  if (!raw || raw.length <= budget) {
    return raw;
  }

  const lines = raw.split(/\r?\n/);
  const { headerIdx, sectionEnd } = findDistillSectionRange(lines);

  if (headerIdx < 0) {
    const marker = "\n…[主画像中段已省略]…\n";
    const avail = Math.max(200, budget - marker.length);
    const headLen = Math.floor(avail * 0.7);
    const tailLen = Math.max(0, avail - headLen);
    return `${raw.slice(0, headLen).trimEnd()}${marker}${raw.slice(-tailLen).trimStart()}`;
  }

  const distilledSection = lines.slice(headerIdx, sectionEnd).join("\n").trim();
  const beforeText = lines.slice(0, headerIdx).join("\n").trim();
  const afterText = lines.slice(sectionEnd).join("\n").trim();
  const bodyParts = [];
  if (beforeText) bodyParts.push(beforeText);
  if (afterText) bodyParts.push(afterText);
  const manualBody = bodyParts.join("\n\n").trim();

  if (!manualBody) {
    return distilledSection;
  }

  const separator = "\n\n";
  const bodyBudget = budget - distilledSection.length - separator.length;

  if (bodyBudget <= 80) {
    if (bodyBudget > 32) {
      return `${manualBody.slice(0, bodyBudget - 1).trimEnd()}…${separator}${distilledSection}`;
    }
    return distilledSection;
  }

  if (manualBody.length <= bodyBudget) {
    return `${manualBody}${separator}${distilledSection}`;
  }

  const marker = "\n…[主画像中段已省略]…\n";
  const avail = Math.max(60, bodyBudget - marker.length);
  const headLen = Math.floor(avail * 0.7);
  const tailLen = Math.max(0, avail - headLen);
  const truncatedBody =
    tailLen > 0
      ? `${manualBody.slice(0, headLen).trimEnd()}${marker}${manualBody.slice(-tailLen).trimStart()}`
      : `${manualBody.slice(0, headLen).trimEnd()}…`;
  return `${truncatedBody}${separator}${distilledSection}`;
}

/**
 * 列出 persona_prompt.md 末尾专属蒸馏小节中的所有自动提炼规则（绝不解析小节之外的手写正文）
 */
export function listDistilledPersonaRules(
  personaPath,
  defaultPersonaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  { maxRules = MAX_DISTILLED_PERSONA_RULES } = {}
) {
  const effectivePath = ensurePersonaFile(personaPath, defaultPersonaPath);
  const resolvedTarget = path.resolve(effectivePath);
  const content = fs.existsSync(resolvedTarget)
    ? fs.readFileSync(resolvedTarget, "utf8")
    : "";
  const lines = content.split(/\r?\n/);
  const { entries } = extractDistilledRuleEntries(lines);
  const rules = entries.map(({ id, text }) => ({ id, text }));
  const count = rules.length;
  return {
    rules,
    count,
    maxRules,
    remainingSlots: Math.max(0, maxRules - count),
  };
}

/**
 * 将用户勾选的习惯规则安全、去重、带硬上限原子追加至 persona_prompt.md 末尾专属小节（绝不自动淘汰旧条或篡改既有私有内容）
 */
export function appendPersonaRules(
  personaPath,
  rules = [],
  defaultPersonaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  { maxRules = MAX_DISTILLED_PERSONA_RULES } = {}
) {
  const effectivePath = ensurePersonaFile(personaPath, defaultPersonaPath);
  const resolvedTarget = path.resolve(effectivePath);

  let originalContent = "";
  if (fs.existsSync(resolvedTarget)) {
    originalContent = fs.readFileSync(resolvedTarget, "utf8");
  }

  const lines = originalContent.split(/\r?\n/);
  const { headerIdx, sectionEnd, entries: existingDistilled } =
    extractDistilledRuleEntries(lines);
  const existingCount = existingDistilled.length;
  const remainingSlots = Math.max(0, maxRules - existingCount);

  const comparisonPool = lines
    .map(normalizeLineForPersonaCompare)
    .filter((l) => l.length >= 4);

  const addedRules = [];
  let skippedCount = 0;

  for (const rawRule of Array.isArray(rules) ? rules : []) {
    const clean = cleanSinglePersonaRule(rawRule);
    if (!clean) {
      skippedCount += 1;
      continue;
    }
    if (isDuplicateOfPersonaLines(clean, comparisonPool, 0.72)) {
      skippedCount += 1;
      continue;
    }
    comparisonPool.push(clean);
    addedRules.push(clean);
  }

  if (addedRules.length === 0) {
    return {
      ok: true,
      capReached: false,
      error: "",
      addedCount: 0,
      skippedCount,
      addedRules: [],
      existingCount,
      maxRules,
      remainingSlots,
      personaPath: resolvedTarget,
    };
  }

  if (existingCount + addedRules.length > maxRules) {
    return {
      ok: false,
      capReached: true,
      addedCount: 0,
      skippedCount,
      addedRules: [],
      existingCount,
      maxRules,
      remainingSlots,
      error:
        remainingSlots === 0
          ? `已达 ${maxRules} 条上限，请先在「已提炼」页签手动删旧腾位后再追加`
          : `超出 ${maxRules} 条上限（当前已有 ${existingCount} 条，最多再追加 ${remainingSlots} 条），请少勾几条或先删旧条腾位`,
      personaPath: resolvedTarget,
    };
  }

  const eol = originalContent.includes("\r\n") ? "\r\n" : "\n";
  const newBulletLines = addedRules.map((r) => `- ${r}`);

  let nextContent;
  if (headerIdx >= 0) {
    const tokens = splitLinesWithEol(originalContent);
    const tokenLineTexts = tokens.map((t) => t.text);
    const { headerIdx: tokHeaderIdx, sectionEnd: tokSectionEnd } =
      findDistillSectionRange(tokenLineTexts);
    const sectionEol = tokens[tokHeaderIdx]?.eol || eol;
    let lastContentIdx = tokHeaderIdx;
    for (let i = tokSectionEnd - 1; i > tokHeaderIdx; i--) {
      if (tokens[i].text.trim().length > 0) {
        lastContentIdx = i;
        break;
      }
    }
    const beforeSlice = tokens.slice(0, lastContentIdx + 1).map((t) => t.raw);
    if (
      beforeSlice.length > 0 &&
      !beforeSlice[beforeSlice.length - 1].endsWith("\n")
    ) {
      beforeSlice[beforeSlice.length - 1] += sectionEol;
    }
    const insertChunks = [];
    if (lastContentIdx === tokHeaderIdx) {
      insertChunks.push(sectionEol);
    }
    for (const bullet of newBulletLines) {
      insertChunks.push(`${bullet}${sectionEol}`);
    }
    const afterSlice = tokens.slice(lastContentIdx + 1).map((t) => t.raw);
    nextContent = [...beforeSlice, ...insertChunks, ...afterSlice].join("");
  } else {
    const trimmedEnd = originalContent.replace(/\s+$/, "");
    const bulletBlock = newBulletLines.join(eol);
    nextContent = trimmedEnd
      ? `${trimmedEnd}${eol}${eol}${DISTILL_SECTION_HEADER}${eol}${eol}${bulletBlock}${eol}`
      : `${DISTILL_SECTION_HEADER}${eol}${eol}${bulletBlock}${eol}`;
  }

  writePersonaFileAtomic(resolvedTarget, nextContent);

  const nextExistingCount = existingCount + addedRules.length;
  return {
    ok: true,
    capReached: false,
    error: "",
    addedCount: addedRules.length,
    skippedCount,
    addedRules,
    existingCount: nextExistingCount,
    maxRules,
    remainingSlots: Math.max(0, maxRules - nextExistingCount),
    personaPath: resolvedTarget,
  };
}

/**
 * 仅从 persona_prompt.md 末尾专属蒸馏小节内删除单条规则（硬不变量：绝不修改小节之外的任何一行手写正文）
 */
export function deleteDistilledPersonaRule(
  personaPath,
  ruleId = "",
  defaultPersonaPath = DEFAULT_TEMPLATE_PERSONA_PATH,
  { maxRules = MAX_DISTILLED_PERSONA_RULES } = {}
) {
  const effectivePath = ensurePersonaFile(personaPath, defaultPersonaPath);
  const resolvedTarget = path.resolve(effectivePath);
  const originalContent = fs.existsSync(resolvedTarget)
    ? fs.readFileSync(resolvedTarget, "utf8")
    : "";
  const tokens = splitLinesWithEol(originalContent);
  const lines = tokens.map((t) => t.text);
  const { headerIdx, sectionEnd, entries } = extractDistilledRuleEntries(lines);
  const currentRules = entries.map(({ id, text }) => ({ id, text }));
  const cleanId = String(ruleId || "").trim();

  if (!cleanId) {
    return {
      ok: false,
      error: "缺少待删除的规则 ID",
      rules: currentRules,
      count: currentRules.length,
      maxRules,
      remainingSlots: Math.max(0, maxRules - currentRules.length),
    };
  }

  const target =
    headerIdx >= 0
      ? entries.find(
          (e) =>
            e.id === cleanId &&
            e.lineIndex > headerIdx &&
            e.lineIndex < sectionEnd
        )
      : null;

  if (!target) {
    return {
      ok: false,
      error: "未在蒸馏小节中找到对应规则",
      rules: currentRules,
      count: currentRules.length,
      maxRules,
      remainingSlots: Math.max(0, maxRules - currentRules.length),
    };
  }

  const remainingCount = entries.length - 1;
  const hasOtherNonBlankInSection = tokens
    .slice(headerIdx + 1, sectionEnd)
    .some((tok, offset) => {
      const absIdx = headerIdx + 1 + offset;
      return absIdx !== target.lineIndex && tok.text.trim().length > 0;
    });

  let nextContent;
  if (remainingCount === 0 && !hasOtherNonBlankInSection) {
    let cutStart = headerIdx;
    while (cutStart > 0 && tokens[cutStart - 1].text.trim() === "") {
      cutStart -= 1;
    }
    const beforeTokens = tokens.slice(0, cutStart);
    const afterTokens = tokens.slice(sectionEnd);
    if (sectionEnd < tokens.length) {
      const sepToken =
        beforeTokens.length > 0 && cutStart < headerIdx
          ? [tokens[cutStart]]
          : [];
      nextContent = [...beforeTokens, ...sepToken, ...afterTokens]
        .map((t) => t.raw)
        .join("");
    } else {
      nextContent = beforeTokens.map((t) => t.raw).join("");
    }
  } else {
    nextContent = [
      ...tokens.slice(0, target.lineIndex),
      ...tokens.slice(target.lineIndex + 1),
    ]
      .map((t) => t.raw)
      .join("");
  }

  writePersonaFileAtomic(resolvedTarget, nextContent);

  const { entries: nextEntries } = extractDistilledRuleEntries(
    nextContent.split(/\r?\n/)
  );
  const nextRules = nextEntries.map(({ id, text }) => ({ id, text }));
  return {
    ok: true,
    error: "",
    rules: nextRules,
    count: nextRules.length,
    maxRules,
    remainingSlots: Math.max(0, maxRules - nextRules.length),
  };
}
