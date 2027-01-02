import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import {
  isEphemeralScratchPath,
  isPureDocOrStaticAsset,
} from "./transcript.mjs";

export const DOMAIN_DEFINITIONS = {
  engineering: {
    id: "engineering",
    label: "代码研发",
    overlay:
      "- [代码研发审视] 优先盯紧根因复现、边界异常与回归测试覆盖；涉及改动时明确最小范围与一手跑测日志，不凭印象拍脑袋。",
  },
  oss_docs: {
    id: "oss_docs",
    label: "开源文档",
    overlay:
      "- [开源文档审视] 警惕拗口术语与 AI 腔，优先对标同类高星开源项目的首屏结构与上手路径；所有指标与宣传口径必须有实测依据。",
  },
  media_content: {
    id: "media_content",
    label: "视频内容",
    overlay:
      "- [视频内容审视] 优先盯紧前 3 秒钩子、全片节奏密度、模块切换的口播自然衔接与纯音频盲听连贯度，避免生硬切场或流水账。",
  },
  research_plan: {
    id: "research_plan",
    label: "科研方案",
    overlay:
      "- [科研方案审视] 优先核查实验前提假设、基线公平性、算力/显存与耗时预算，以及指标数据来源口径是否自洽。",
  },
  general: {
    id: "general",
    label: "通用协作",
    overlay: "",
  },
};

const CODE_FILE_RE =
  /\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sh|ps1|sql|yaml|yml|toml|dockerfile)$/i;
const DOC_FILE_RE = /(?:README|CHANGELOG|CONTRIBUTING|BENCHMARKS?|\.mdx?)$/i;

const DOMAIN_PATTERNS = {
  engineering: [
    /\b(?:bug|fix|debug|test|unit\s*test|e2e|ci|cd|pr|commit|git|branch|merge|lint|build|npm|pytest|cargo|docker|api|mcp|rpc|http|timeout|error|exception|stack|refactor|lint|typescript|node|python)\b/i,
    /报错|单测|测试|重构|修复|接口|函数|依赖|打包|编译|分支|合并|回滚|超时|竞态|日志|排查|代码|仓库|脚本|插件|配置/,
  ],
  oss_docs: [
    /\b(?:readme|changelog|github|release|star|open[\s-]*source|badge|benchmark|doc|docs|markdown|landing|copywriting)\b/i,
    /开源|文档|简介|首屏|文案|宣传|口径|高星|社区|发版|使用说明|上手|ai\s*味|拗口|说人话/i,
  ],
  media_content: [
    /\b(?:remotion|ffmpeg|9:16|16:9|4k|60fps|bgm|tts|srt|mp4|video|audio|voice|caption)\b/i,
    /视频|剪辑|竖屏|横屏|口播|转场|字幕|分镜|审片|盲听|完播|成片|配音|音色|封面|小红书|抖音|b站|节奏|渲染|混音/,
  ],
  research_plan: [
    /\b(?:vla|vlm|llm|sft|rl|lora|gpu|a100|h100|colab|dataset|eval|ablation|baseline|epoch|seed|paper|arxiv|benchmark|checkpoint|libero|smolvla)\b/i,
    /论文|实验|数据集|训练|微调|基线|消融|显存|算力|指标|评测|模型对比|调研|架构选型|可行性|假设/,
  ],
};

/**
 * 零延迟本地多标签领域识别（允许复合命中最多 2 个领域，如“写 Remotion 代码做视频”同时命中 engineering + media_content）
 */
export function detectDialogueDomains({
  initialUserGoal = "",
  aiClosingHook = "",
  recentTurns = [],
  executionSignals = null,
} = {}) {
  const scores = {
    engineering: 0,
    oss_docs: 0,
    media_content: 0,
    research_plan: 0,
  };

  const files = Array.isArray(executionSignals?.touchedFiles)
    ? executionSignals.touchedFiles
    : [];
  const toolKinds = Array.isArray(executionSignals?.toolKinds)
    ? executionSignals.toolKinds
    : [];

  for (const f of files) {
    if (DOC_FILE_RE.test(f)) scores.oss_docs += 3;
    else if (CODE_FILE_RE.test(f)) scores.engineering += 2;
  }
  if (toolKinds.includes("修改文件") || toolKinds.includes("执行命令")) {
    scores.engineering += 1.5;
  }

  const latestTurn =
    Array.isArray(recentTurns) && recentTurns.length > 0
      ? recentTurns[recentTurns.length - 1]
      : null;

  const weightedTexts = [
    { text: String(aiClosingHook || ""), weight: 2.0 },
    { text: String(latestTurn?.userText || ""), weight: 1.8 },
    { text: String(initialUserGoal || ""), weight: 1.4 },
    {
      text: Array.isArray(recentTurns)
        ? recentTurns
            .slice(-3)
            .map((t) => `${t?.userText || ""} ${t?.assistantText || ""}`)
            .join("\n")
            .slice(0, 1800)
        : "",
      weight: 0.8,
    },
  ];

  for (const { text, weight } of weightedTexts) {
    if (!text) continue;
    for (const [domain, patterns] of Object.entries(DOMAIN_PATTERNS)) {
      let hits = 0;
      for (const re of patterns) {
        const matches = text.match(new RegExp(re.source, "gi"));
        if (matches) hits += Math.min(matches.length, 4);
      }
      if (hits > 0) {
        scores[domain] += Math.min(hits, 5) * weight;
      }
    }
  }

  const ranked = Object.entries(scores)
    .filter(([, score]) => score >= 2.5)
    .sort((a, b) => b[1] - a[1]);

  if (ranked.length === 0) {
    return ["general"];
  }

  const picked = [ranked[0][0]];
  if (ranked.length >= 2 && ranked[1][1] >= Math.max(3.5, ranked[0][1] * 0.55)) {
    picked.push(ranked[1][0]);
  }
  return picked;
}

export function formatDomainLabels(domains = []) {
  return (Array.isArray(domains) ? domains : [])
    .map((id) => DOMAIN_DEFINITIONS[id]?.label || "")
    .filter(Boolean);
}

export function buildDomainOverlayBlock(domains = []) {
  const lines = (Array.isArray(domains) ? domains : [])
    .map((id) => DOMAIN_DEFINITIONS[id]?.overlay || "")
    .filter(Boolean);
  return lines.join("\n");
}

// 轻量 Git 态势内存缓存（按 gitRoot 缓存 5s，上限 32 条防内存无限增长）
const gitStateCache = new Map();
const GIT_CACHE_TTL_MS = 5000;
const MAX_GIT_CACHE_ENTRIES = 32;

function setGitStateCache(gitRoot, entry) {
  if (gitStateCache.has(gitRoot)) {
    gitStateCache.delete(gitRoot);
  } else if (gitStateCache.size >= MAX_GIT_CACHE_ENTRIES) {
    const oldestKey = gitStateCache.keys().next().value;
    if (oldestKey !== undefined) gitStateCache.delete(oldestKey);
  }
  gitStateCache.set(gitRoot, entry);
}

function findGitRootFromPath(rawFilePath) {
  if (typeof rawFilePath !== "string" || !rawFilePath.trim()) return null;
  let dir;
  try {
    const trimmed = rawFilePath.trim();
    if (!path.isAbsolute(trimmed)) return null;
    const resolved = path.resolve(trimmed);
    if (fs.existsSync(resolved)) {
      const st = fs.statSync(resolved);
      dir = st.isDirectory() ? resolved : path.dirname(resolved);
    } else {
      dir = path.dirname(resolved);
      if (!fs.existsSync(dir)) return null;
    }
  } catch {
    return null;
  }

  let current = dir;
  for (let depth = 0; depth < 8; depth++) {
    const gitMarker = path.join(current, ".git");
    if (fs.existsSync(gitMarker)) {
      return current;
    }
    const parent = path.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return null;
}

function parseGitStatusBranchHeader(header) {
  let branch = "detached";
  let ahead = 0;
  let behind = 0;

  if (typeof header !== "string" || !header.startsWith("##")) {
    return { branch, ahead, behind };
  }

  let body = header.slice(2).trim();
  if (!body) {
    return { branch, ahead, behind };
  }

  const bracketMatch = body.match(/\s+\[([^\]]+)\]\s*$/);
  if (bracketMatch) {
    const bracketContent = bracketMatch[1];
    const aheadMatch = bracketContent.match(/\bahead\s+(\d+)/i);
    const behindMatch = bracketContent.match(/\bbehind\s+(\d+)/i);
    if (aheadMatch) ahead = Number(aheadMatch[1]) || 0;
    if (behindMatch) behind = Number(behindMatch[1]) || 0;
    body = body.slice(0, bracketMatch.index).trim();
  }

  const unbornMatch = body.match(
    /^(?:No commits yet on|Initial commit on)\s+(.+)$/i
  );
  if (unbornMatch) {
    const local = unbornMatch[1].split("...")[0].trim();
    branch = local || "detached";
    return { branch, ahead, behind };
  }

  if (/^HEAD(?:\s+\(no branch\))?$/i.test(body)) {
    return { branch: "detached", ahead, behind };
  }

  const localBranch = body.split("...")[0].trim();
  if (localBranch && !/^HEAD$/i.test(localBranch)) {
    branch = localBranch;
  }

  return { branch, ahead, behind };
}

/**
 * 零泄露只读工作区 Git 态势探查（仅提炼 branch / 脏文件数 / ahead / behind，绝不传路径或代码 diff，400ms 超时兜底）
 */
export function inspectWorkspaceGitState(
  rawFilePaths = [],
  { timeoutMs = 400 } = {}
) {
  if (!Array.isArray(rawFilePaths) || rawFilePaths.length === 0) {
    return null;
  }

  let gitRoot = null;
  for (const p of rawFilePaths) {
    gitRoot = findGitRootFromPath(p);
    if (gitRoot) break;
  }
  if (!gitRoot) return null;

  const now = Date.now();
  const cached = gitStateCache.get(gitRoot);
  if (cached && now - cached.checkedAt < GIT_CACHE_TTL_MS) {
    return cached.state ? { ...cached.state } : null;
  }

  try {
    const stdout = execFileSync(
      "git",
      ["--no-optional-locks", "-C", gitRoot, "status", "--porcelain=v1", "-b"],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }
    );

    const lines = String(stdout || "")
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    if (lines.length === 0) {
      setGitStateCache(gitRoot, { checkedAt: now, state: null });
      return null;
    }

    const { branch, ahead, behind } = parseGitStatusBranchHeader(lines[0]);
    const dirtyCount = Math.max(0, lines.length - 1);
    const state = { branch, dirtyCount, ahead, behind };
    setGitStateCache(gitRoot, { checkedAt: now, state });
    return { ...state };
  } catch {
    setGitStateCache(gitRoot, { checkedAt: now, state: null });
    return null;
  }
}

export function formatWorkspaceGitLine(gitState) {
  if (!gitState || !gitState.branch) return "";
  const parts = [`branch=${gitState.branch}`];
  parts.push(
    gitState.dirtyCount > 0
      ? `未提交改动 ${gitState.dirtyCount} 个文件`
      : "工作区干净"
  );
  if (gitState.ahead > 0) parts.push(`领先远端 ${gitState.ahead} 个提交`);
  if (gitState.behind > 0) parts.push(`落后远端 ${gitState.behind} 个提交`);
  return `工作区 Git 态势：${parts.join("，")}`;
}

const RADAR_SENSITIVE_FILE_RE =
  /(?:^\.env(?:\.|$)|credentials?|secrets?|id_rsa|id_ed25519|\.(?:pem|key|p12|pfx|kdbx)$|个人背景档案|token.*\.json$)/i;
const RADAR_OS_USER_LOWER = (() => {
  try {
    return String(os.userInfo().username || "").toLowerCase();
  } catch {
    return "";
  }
})();

function deriveSafePrimaryFileLabel(rawAbsPath) {
  const normalized = String(rawAbsPath || "")
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/");
  const segments = normalized
    .split("/")
    .map((s) => s.trim())
    .filter(
      (s) => Boolean(s) && s !== "." && s !== ".." && !/^[a-z]:$/i.test(s)
    );
  if (segments.length === 0) return path.basename(String(rawAbsPath || ""));
  const leaf = segments[segments.length - 1];
  if (segments.length >= 2) {
    const parent = segments[segments.length - 2];
    const grandParent = segments.length >= 3 ? segments[segments.length - 3] : "";
    const parentIsSensitiveOrUser =
      /^(?:users|home|appdata|temp|tmp|program files|desktop|documents|downloads)$/i.test(
        parent
      ) ||
      /^(?:users|home)$/i.test(grandParent) ||
      (RADAR_OS_USER_LOWER && parent.toLowerCase() === RADAR_OS_USER_LOWER);
    if (!parentIsSensitiveOrUser) {
      return `${parent}/${leaf}`;
    }
  }
  return leaf;
}

function resolvePrimaryRadarFile(
  executionSignals,
  verifiableEditedFiles = [],
  editedFiles = []
) {
  const rawUiPaths = Array.isArray(executionSignals?._editedRawPathsForUiOnly)
    ? executionSignals._editedRawPathsForUiOnly
    : [];
  const validEntries = [];
  for (const raw of rawUiPaths) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) continue;
    if (isEphemeralScratchPath(trimmed)) continue;
    const leaf = path.basename(trimmed);
    if (!leaf || RADAR_SENSITIVE_FILE_RE.test(leaf)) continue;
    try {
      const st = fs.statSync(trimmed);
      if (!st.isFile()) continue;
      validEntries.push(trimmed);
    } catch {
      // 文件不存在或不可读时继续检查下一条候选路径
    }
  }
  if (validEntries.length === 0) {
    return { primaryFileLabel: "", primaryFileUri: "" };
  }

  const preferredRaw =
    validEntries.find(
      (p) => !isPureDocOrStaticAsset(p) && !isEphemeralScratchPath(p)
    ) || validEntries[0];

  const normP = preferredRaw.replace(/\\/g, "/").toLowerCase();
  const labelPool =
    verifiableEditedFiles.length > 0 ? verifiableEditedFiles : editedFiles;
  const matchedLabel =
    labelPool.find((f) => {
      const normF = String(f || "").replace(/\\/g, "/").toLowerCase();
      return Boolean(normF) && (normP.endsWith(`/${normF}`) || normP === normF);
    }) ||
    editedFiles.find((f) => {
      const normF = String(f || "").replace(/\\/g, "/").toLowerCase();
      return Boolean(normF) && (normP.endsWith(`/${normF}`) || normP === normF);
    });

  return {
    primaryFileLabel: matchedLabel || deriveSafePrimaryFileLabel(preferredRaw),
    primaryFileUri: pathToFileURL(path.resolve(preferredRaw)).href,
  };
}

/**
 * 0ms 本地高信噪比闭环雷达：仅在真有闭环事项时亮条，其余默认返回 null（0px 隐身）
 */
export function buildLocalOpenLoopRadar({
  executionSignals = null,
  gitState = null,
  aiClosingHook = "",
  turnStatus = "ready",
} = {}) {
  void aiClosingHook;
  if (turnStatus === "empty") return null;

  const hadToolError = Boolean(executionSignals?.hadToolError);
  const editedFiles = Array.isArray(executionSignals?.editedFiles)
    ? executionSignals.editedFiles.filter(
        (f) => typeof f === "string" && f.trim()
      )
    : [];
  const verifiableEditedFiles = Array.isArray(
    executionSignals?.verifiableEditedFiles
  )
    ? executionSignals.verifiableEditedFiles.filter(
        (f) => typeof f === "string" && f.trim()
      )
    : editedFiles.filter((f) => {
        const norm = f.trim().replace(/\\/g, "/");
        return !isPureDocOrStaticAsset(norm) && !/^scratch\//i.test(norm);
      });
  const ranVerifyCommand = Boolean(executionSignals?.ranVerifyCommand);
  const hasPendingSteps = Boolean(executionSignals?.hasPendingSteps);
  const dirtyCount = Number(gitState?.dirtyCount) || 0;
  const ahead = Number(gitState?.ahead) || 0;

  let hit = null;
  if (hadToolError) {
    hit = {
      severity: "warn",
      badge: "有报错",
      summary: "本轮末尾工具执行失败，建议先核查报错日志",
    };
  } else if (
    turnStatus === "ready" &&
    verifiableEditedFiles.length > 0 &&
    !ranVerifyCommand
  ) {
    hit = {
      severity: "warn",
      badge: "未跑测",
      summary: `本轮改了 ${verifiableEditedFiles.length} 个代码/配置文件，未见测试或构建验证`,
    };
  } else if (hasPendingSteps) {
    hit = {
      severity: "info",
      badge: "待闭环",
      summary: "任务清单仍有未完成步骤待推进",
    };
  } else if (verifiableEditedFiles.length > 0 && ranVerifyCommand) {
    hit = {
      severity: "ok",
      badge: "已验证",
      summary:
        dirtyCount > 0
          ? `改了 ${verifiableEditedFiles.length} 个代码文件且已验证，工作区 ${dirtyCount} 处未提交`
          : `本轮改了 ${verifiableEditedFiles.length} 个代码文件且已执行验证`,
    };
  } else if (ahead > 0 && dirtyCount === 0) {
    hit = {
      severity: "info",
      badge: "待推送",
      summary: `工作区已干净，本地领先远端 ${ahead} 个提交`,
    };
  }

  if (!hit) return null;

  const { primaryFileLabel, primaryFileUri } = resolvePrimaryRadarFile(
    executionSignals,
    verifiableEditedFiles,
    editedFiles
  );

  return {
    severity: hit.severity,
    badge: hit.badge,
    summary: hit.summary,
    detail: "",
    source: "local",
    primaryFileLabel,
    primaryFileUri,
  };
}

function cleanRadarNoteText(rawNote) {
  let clean = String(rawNote ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/^\s*[-*•]+\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”「」]+|["'“”「」]+$/g, "")
    .trim();
  if (!clean) return "";
  if (clean.length > 32) {
    clean = `${clean.slice(0, 31).trimEnd()}…`;
  }
  return clean;
}

/**
 * 合并本地规则雷达与模型可选精简 radarNote（本地硬告警 warn 永不被模型弱文本冲淡）
 */
export function mergeOpenLoopRadar(localRadar, modelRadarNote = "") {
  const cleanNote = cleanRadarNoteText(modelRadarNote);
  if (!cleanNote) {
    return localRadar ? { ...localRadar } : null;
  }

  if (localRadar?.severity === "warn") {
    return {
      severity: "warn",
      badge: localRadar.badge,
      summary: localRadar.summary,
      detail: cleanNote,
      source: "hybrid",
      primaryFileLabel: localRadar.primaryFileLabel || "",
      primaryFileUri: localRadar.primaryFileUri || "",
    };
  }

  return {
    severity: localRadar?.severity || "info",
    badge: localRadar?.badge || "本轮要点",
    summary: cleanNote,
    detail:
      localRadar?.summary && localRadar.summary !== cleanNote
        ? localRadar.summary
        : "",
    source: "hybrid",
    primaryFileLabel: localRadar?.primaryFileLabel || "",
    primaryFileUri: localRadar?.primaryFileUri || "",
  };
}
