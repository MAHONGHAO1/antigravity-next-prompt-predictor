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

  const fallback =
    templatePath && fs.existsSync(templatePath)
      ? templatePath
      : DEFAULT_TEMPLATE_PERSONA_PATH;

  if (fs.existsSync(targetPath)) {
    if (
      fallback &&
      fs.existsSync(fallback) &&
      path.resolve(targetPath) !== path.resolve(fallback)
    ) {
      try {
        const existing = fs.readFileSync(targetPath, "utf8");
        if (
          isUntouchedLegacyV020Persona(existing) ||
          isUntouchedLegacyV030Persona(existing) ||
          isUntouchedLegacyV041Persona(existing)
        ) {
          fs.copyFileSync(fallback, targetPath);
        }
      } catch {
        // 读取或升级失败时保持现有文件不动
      }
    }
    return targetPath;
  }

  if (
    fallback &&
    fs.existsSync(fallback) &&
    path.resolve(targetPath) !== path.resolve(fallback)
  ) {
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.copyFileSync(fallback, targetPath);
      return targetPath;
    } catch {
      return fallback;
    }
  }
  return fs.existsSync(fallback) ? fallback : targetPath;
}
