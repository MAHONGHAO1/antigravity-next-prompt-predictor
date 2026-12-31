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

/**
 * 将用户勾选的习惯规则安全、去重、原子追加至 persona_prompt.md 末尾专属小节（绝不覆盖或篡改既有私有内容）
 */
export function appendPersonaRules(
  personaPath,
  rules = [],
  defaultPersonaPath = DEFAULT_TEMPLATE_PERSONA_PATH
) {
  const effectivePath = ensurePersonaFile(personaPath, defaultPersonaPath);
  const resolvedTarget = path.resolve(effectivePath);

  let originalContent = "";
  if (fs.existsSync(resolvedTarget)) {
    originalContent = fs.readFileSync(resolvedTarget, "utf8");
  }

  const comparisonPool = originalContent
    .split(/\r?\n/)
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
      addedCount: 0,
      skippedCount,
      addedRules: [],
      personaPath: resolvedTarget,
    };
  }

  const eol = originalContent.includes("\r\n") ? "\r\n" : "\n";
  const newBulletLines = addedRules.map((r) => `- ${r}`);
  const lines = originalContent.split(/\r?\n/);
  const headerIdx = lines.findIndex(
    (line) => line.trim() === DISTILL_SECTION_HEADER
  );

  let nextContent;
  if (headerIdx >= 0) {
    let sectionEnd = lines.length;
    for (let i = headerIdx + 1; i < lines.length; i++) {
      if (/^#{1,6}\s/.test(lines[i])) {
        sectionEnd = i;
        break;
      }
    }
    let lastContentIdx = headerIdx;
    for (let i = sectionEnd - 1; i > headerIdx; i--) {
      if (lines[i].trim().length > 0) {
        lastContentIdx = i;
        break;
      }
    }
    const insertLines =
      lastContentIdx === headerIdx ? ["", ...newBulletLines] : newBulletLines;
    const updatedLines = [
      ...lines.slice(0, lastContentIdx + 1),
      ...insertLines,
      ...lines.slice(lastContentIdx + 1),
    ];
    nextContent = updatedLines.join(eol);
    if (!nextContent.endsWith(eol)) {
      nextContent += eol;
    }
  } else {
    const trimmedEnd = originalContent.replace(/\s+$/, "");
    const bulletBlock = newBulletLines.join(eol);
    nextContent = trimmedEnd
      ? `${trimmedEnd}${eol}${eol}${DISTILL_SECTION_HEADER}${eol}${eol}${bulletBlock}${eol}`
      : `${DISTILL_SECTION_HEADER}${eol}${eol}${bulletBlock}${eol}`;
  }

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

  return {
    addedCount: addedRules.length,
    skippedCount,
    addedRules,
    personaPath: resolvedTarget,
  };
}
