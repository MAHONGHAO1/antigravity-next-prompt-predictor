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

const personaCheckedCache = new Map();
const MAX_PERSONA_CACHE_ENTRIES = 16;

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
