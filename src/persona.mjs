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
 * 解析个人沟通画像路径与默认模板路径：
 * 优先级：环境变量 PREDICTOR_PERSONA_PATH > CLI --persona 参数（插件模式下为 ${PLUGIN_DATA}/persona_prompt.md）> 默认模板路径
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

/**
 * 首次运行时将默认模板复制至用户持久化路径（已存在则绝不覆盖用户修改）
 */
export function ensurePersonaFile(
  targetPath,
  templatePath = DEFAULT_TEMPLATE_PERSONA_PATH
) {
  if (!targetPath) return templatePath;
  if (fs.existsSync(targetPath)) {
    return targetPath;
  }

  const fallback =
    templatePath && fs.existsSync(templatePath)
      ? templatePath
      : DEFAULT_TEMPLATE_PERSONA_PATH;

  if (fallback && fs.existsSync(fallback) && path.resolve(targetPath) !== path.resolve(fallback)) {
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
