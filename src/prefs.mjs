import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_PLUGIN_DATA_PERSONA_PATH,
  PROJECT_ROOT,
  isPathInsideDir,
  resolveDataDirEnv,
} from "./persona.mjs";
import {
  DEFAULT_LENGTH_MODE,
  DEFAULT_THINKING_LEVEL,
  GEMINI_MODEL,
  LENGTH_MODE_OPTIONS,
  MODEL_OPTIONS,
  THINKING_LEVEL_OPTIONS,
} from "./gemini.mjs";

export const DEFAULT_QUICK_PHRASES = [
  { label: "确认开工", text: "确认，就按推荐方案直接开工。" },
  { label: "继续", text: "继续" },
  {
    label: "说人话",
    text: "说人话，直接讲核心结论和要怎么改，别堆术语。",
  },
  {
    label: "自查 Review",
    text: "把刚才的改动自己 review 一遍，重点查漏测、边界问题和多余改动。",
  },
  {
    label: "你实测了吗",
    text: "你自己实测验证过了吗？把真实输出或现象贴出来，别靠猜。",
  },
  {
    label: "先拷问方案",
    text: "先别动手，逐个追问我把未定决策和风险拍板清楚再改。",
  },
];

const LEGACY_V03_QUICK_PHRASES = [
  { label: "继续", text: "继续" },
  {
    label: "Review 改动",
    text: "把刚才的改动自己 review 一遍，看看有没有边界问题或漏掉的地方。",
  },
  {
    label: "跑测试贴结果",
    text: "本机实测跑一遍测试，把真实输出贴出来看一下。",
  },
  {
    label: "说人话讲重点",
    text: "说人话，直接讲核心结论和要怎么改，别堆术语。",
  },
  {
    label: "只改这处别加戏",
    text: "只改这一处，别动无关文件，也别加没要求的配置和抽象。",
  },
  {
    label: "核对并 commit",
    text: "按规矩核对一遍变更清单和测试结果，没问题就 commit 掉。",
  },
];

function isUntouchedLegacyV03QuickPhrases(list) {
  if (!Array.isArray(list) || list.length !== LEGACY_V03_QUICK_PHRASES.length) {
    return false;
  }
  return LEGACY_V03_QUICK_PHRASES.every(
    (expected, idx) =>
      String(list[idx]?.label || "").trim() === expected.label &&
      String(list[idx]?.text || "").trim() === expected.text
  );
}

export const DEFAULT_UI_PREFS_PATH = path.join(
  path.dirname(DEFAULT_PLUGIN_DATA_PERSONA_PATH),
  "ui_prefs.json"
);

const VALID_MODEL_IDS = new Set(MODEL_OPTIONS.map((m) => m.id));
const VALID_THINKING_IDS = new Set(THINKING_LEVEL_OPTIONS.map((t) => t.id));
const VALID_LENGTH_IDS = new Set(LENGTH_MODE_OPTIONS.map((m) => m.id));
const MODEL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,64}$/i;

const uiPrefsCache = new Map();
const MAX_PREFS_CACHE_ENTRIES = 16;
let atomicPrefsTmpSeq = 0;

function cloneUiPrefs(prefs) {
  return {
    model: prefs.model,
    thinkingLevel: prefs.thinkingLevel,
    lengthMode: prefs.lengthMode,
    dualTrack: prefs.dualTrack,
    quickPhrases: prefs.quickPhrases.map((p) => ({ ...p })),
    lastDistilledAt: prefs.lastDistilledAt || "",
  };
}

function setUiPrefsCache(resolvedPath, entry) {
  if (uiPrefsCache.has(resolvedPath)) {
    uiPrefsCache.delete(resolvedPath);
  } else if (uiPrefsCache.size >= MAX_PREFS_CACHE_ENTRIES) {
    const oldest = uiPrefsCache.keys().next().value;
    if (oldest !== undefined) uiPrefsCache.delete(oldest);
  }
  uiPrefsCache.set(resolvedPath, entry);
}

/**
 * 解析持久化偏好文件路径（PREDICTOR_PREFS_PATH > PREDICTOR_DATA_DIR/ui_prefs.json > CLI --prefs > ${PLUGIN_DATA}/ui_prefs.json）
 */
export function resolvePrefsPath({ prefsArg = "", personaPath = "" } = {}) {
  const envOverride = (process.env.PREDICTOR_PREFS_PATH || "").trim();
  if (envOverride) {
    return path.resolve(envOverride);
  }

  const dataDir = resolveDataDirEnv();
  if (dataDir) {
    return path.join(dataDir, "ui_prefs.json");
  }

  const trimmedArg = String(prefsArg || "").trim();
  if (trimmedArg && !trimmedArg.includes("${")) {
    return path.resolve(trimmedArg);
  }

  if (personaPath) {
    const resolvedPersona = path.resolve(personaPath);
    const repoConfigDir = path.resolve(PROJECT_ROOT, "config");
    if (!isPathInsideDir(resolvedPersona, repoConfigDir)) {
      return path.join(path.dirname(resolvedPersona), "ui_prefs.json");
    }
  }

  return DEFAULT_UI_PREFS_PATH;
}

export function normalizeQuickPhrases(list) {
  if (!Array.isArray(list)) {
    return DEFAULT_QUICK_PHRASES.map((p) => ({ ...p }));
  }

  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rawLabel = String(item.label ?? "")
      .replace(/\s+/g, " ")
      .trim();
    const rawText = String(item.text ?? "")
      .replace(/\r\n/g, "\n")
      .trim();
    if (!rawLabel || !rawText) continue;
    out.push({
      label: rawLabel.length > 14 ? rawLabel.slice(0, 14) : rawLabel,
      text: rawText.length > 240 ? rawText.slice(0, 240) : rawText,
    });
    if (out.length >= 8) break;
  }

  return out.length > 0
    ? out
    : DEFAULT_QUICK_PHRASES.map((p) => ({ ...p }));
}

function normalizeModelId(rawModel) {
  const s = String(rawModel ?? "").trim();
  if (!s) return GEMINI_MODEL;
  if (s === "gemini-helium") return GEMINI_MODEL;
  if (s === "gemini-3.1-flash-lite-preview") return "gemini-3.1-flash-lite";
  if (VALID_MODEL_IDS.has(s)) return s;
  if (MODEL_ID_RE.test(s)) return s;
  return GEMINI_MODEL;
}

function normalizeThinkingLevel(rawLevel) {
  const s = String(rawLevel ?? "")
    .trim()
    .toLowerCase();
  if (VALID_THINKING_IDS.has(s)) return s;
  return DEFAULT_THINKING_LEVEL;
}

function normalizeLengthModePref(rawMode) {
  const s = String(rawMode ?? "")
    .trim()
    .toLowerCase();
  if (VALID_LENGTH_IDS.has(s)) return s;
  return DEFAULT_LENGTH_MODE;
}

function normalizeLastDistilledAt(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 64) return "";
  const ts = Date.parse(s);
  if (!Number.isFinite(ts)) return "";
  return /^\d{4}-\d{2}-\d{2}T/.test(s) ? s : new Date(ts).toISOString();
}

export function loadUiPrefs(prefsPath = DEFAULT_UI_PREFS_PATH) {
  const defaults = {
    model: GEMINI_MODEL,
    thinkingLevel: DEFAULT_THINKING_LEVEL,
    lengthMode: DEFAULT_LENGTH_MODE,
    dualTrack: true,
    quickPhrases: DEFAULT_QUICK_PHRASES.map((p) => ({ ...p })),
    lastDistilledAt: "",
  };

  if (!prefsPath) {
    return defaults;
  }

  const resolvedPath = path.resolve(prefsPath);
  let st;
  try {
    st = fs.statSync(resolvedPath);
  } catch {
    uiPrefsCache.delete(resolvedPath);
    return defaults;
  }

  const cached = uiPrefsCache.get(resolvedPath);
  if (
    cached &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs &&
    cached.size === st.size &&
    cached.ino === st.ino
  ) {
    return cloneUiPrefs(cached.prefs);
  }

  try {
    const raw = fs.readFileSync(resolvedPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      uiPrefsCache.delete(resolvedPath);
      return defaults;
    }

    const hasExplicitThinking =
      typeof parsed.thinkingLevel === "string" && parsed.thinkingLevel.trim().length > 0;
    const rawModelStr = String(parsed.model ?? "").trim();
    let model = normalizeModelId(rawModelStr);

    // 一次性平滑升级：旧版 v0.3.x 无 thinkingLevel 字段，若曾停留在极速/受限默认模型则自动切到强推理 gemini-4-hydrogen
    if (
      !hasExplicitThinking &&
      (rawModelStr === "gemini-3.1-flash-lite-preview" ||
        rawModelStr === "gemini-helium")
    ) {
      model = GEMINI_MODEL;
    }

    const quickPhrases = isUntouchedLegacyV03QuickPhrases(parsed.quickPhrases)
      ? DEFAULT_QUICK_PHRASES.map((p) => ({ ...p }))
      : normalizeQuickPhrases(parsed.quickPhrases);

    const loaded = {
      model,
      thinkingLevel: normalizeThinkingLevel(parsed.thinkingLevel),
      lengthMode: normalizeLengthModePref(parsed.lengthMode),
      dualTrack:
        typeof parsed.dualTrack === "boolean" ? parsed.dualTrack : true,
      quickPhrases,
      lastDistilledAt: normalizeLastDistilledAt(parsed.lastDistilledAt),
    };

    setUiPrefsCache(resolvedPath, {
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      size: st.size,
      ino: st.ino,
      prefs: loaded,
    });
    return cloneUiPrefs(loaded);
  } catch {
    uiPrefsCache.delete(resolvedPath);
    return defaults;
  }
}

export function saveUiPrefs(prefsPath = DEFAULT_UI_PREFS_PATH, partial = {}) {
  const current = loadUiPrefs(prefsPath);
  const next = {
    model:
      partial && typeof partial.model === "string" && partial.model.trim()
        ? normalizeModelId(partial.model)
        : current.model,
    thinkingLevel:
      partial &&
      typeof partial.thinkingLevel === "string" &&
      partial.thinkingLevel.trim()
        ? normalizeThinkingLevel(partial.thinkingLevel)
        : current.thinkingLevel,
    lengthMode:
      partial &&
      typeof partial.lengthMode === "string" &&
      partial.lengthMode.trim()
        ? normalizeLengthModePref(partial.lengthMode)
        : current.lengthMode,
    dualTrack:
      partial && typeof partial.dualTrack === "boolean"
        ? partial.dualTrack
        : current.dualTrack,
    quickPhrases:
      partial && Array.isArray(partial.quickPhrases)
        ? normalizeQuickPhrases(partial.quickPhrases)
        : current.quickPhrases,
    lastDistilledAt:
      partial && typeof partial.lastDistilledAt === "string"
        ? normalizeLastDistilledAt(partial.lastDistilledAt)
        : current.lastDistilledAt,
  };

  const resolvedPath = path.resolve(prefsPath);
  const dir = path.dirname(resolvedPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.ui_prefs.${process.pid}.${Date.now()}.${++atomicPrefsTmpSeq}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, resolvedPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // 忽略临时文件清理失败
    }
    throw err;
  } finally {
    uiPrefsCache.delete(resolvedPath);
  }

  return cloneUiPrefs(next);
}
