import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_TURNS = 5;
export const MAX_CHARS_PER_MESSAGE = 1200;

const INITIAL_TAIL_BYTES = 256 * 1024;
const EXPANDED_TAIL_BYTES = 1024 * 1024;
const RADAR_TAIL_BYTES = 128 * 1024;
const SUMMARY_CACHE_MAX = 128;
const RADAR_INPUTS_CACHE_MAX = 16;

// 基于 path + mtimeMs + size 的只读摘要缓存，避免每次轮询对未变更会话重复 open/read
const transcriptSummaryCache = new Map();
// 基于 path + mtimeMs + size + ctimeMs + ino 的轻量雷达输入缓存（上限 16）
const radarInputsCache = new Map();

/**
 * 清洗用户消息：仅提取 <USER_REQUEST> 内部正文，剥离时间戳、模型切换、系统注入与临时元数据
 */
export function cleanUserRequestText(rawContent) {
  if (typeof rawContent !== "string" || !rawContent) return "";
  let text = rawContent;

  const reqMatch = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (reqMatch) {
    text = reqMatch[1];
  } else {
    text = text
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, "")
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
      .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, "");
  }

  text = text.replace(/<truncated \d+ bytes>/gi, " …[中间已省略]… ");
  return text.trim();
}

/**
 * 清洗 AI 最终回复纯文本：剔除附加的系统提示块与截断占位符
 */
export function cleanModelReplyText(rawContent) {
  if (typeof rawContent !== "string" || !rawContent) return "";
  let text = rawContent
    .replace(
      /The following is a <SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi,
      ""
    )
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, "")
    .replace(/<EPHEMERAL_MESSAGE>[\s\S]*?<\/EPHEMERAL_MESSAGE>/gi, "")
    .replace(/<truncated \d+ bytes>/gi, " …[中间已省略]… ");
  return text.trim();
}

/**
 * 单条过长文本自动头尾截断，防止大段代码或长文撑爆上下文
 */
export function truncateSingleMessage(
  text,
  maxChars = MAX_CHARS_PER_MESSAGE
) {
  const clean = String(text ?? "").trim();
  if (clean.length <= maxChars) return clean;
  const headLen = Math.floor(maxChars * 0.65);
  const tailLen = Math.max(120, maxChars - headLen - 32);
  return `${clean.slice(0, headLen).trimEnd()}\n…[单条过长已截断，原长 ${clean.length} 字]…\n${clean.slice(-tailLen).trimStart()}`;
}

/**
 * 尾重头轻截断（30% 开头 + 70% 结尾）：用于最后一轮 AI 回复，优先保留结尾结论、选项与追问
 */
export function truncateTailHeavy(text, maxChars = 2400) {
  const clean = String(text ?? "").trim();
  if (clean.length <= maxChars) return clean;
  const headLen = Math.floor(maxChars * 0.3);
  const tailLen = Math.max(240, maxChars - headLen - 32);
  return `${clean.slice(0, headLen).trimEnd()}\n…[单条过长已截断，原长 ${clean.length} 字]…\n${clean.slice(-tailLen).trimStart()}`;
}

/**
 * 判断单条 transcript 记录是否为用户显式输入
 */
export function isExplicitUserStep(step) {
  return (
    Boolean(step) &&
    step.source === "USER_EXPLICIT" &&
    step.type === "USER_INPUT" &&
    typeof step.content === "string"
  );
}

/**
 * 判断单条 transcript 记录是否为一轮对话结束的最终 PLANNER_RESPONSE
 * （剔除带 tool_calls 的中间工具调度步骤、GENERIC 工具结果、thinking 和未完成状态）
 */
export function isFinalPlannerResponseStep(step) {
  if (!step || step.source !== "MODEL" || step.type !== "PLANNER_RESPONSE") {
    return false;
  }
  if (step.status && step.status !== "DONE") {
    return false;
  }
  if (Array.isArray(step.tool_calls) && step.tool_calls.length > 0) {
    return false;
  }
  if (typeof step.content !== "string") {
    return false;
  }
  return cleanModelReplyText(step.content).length > 0;
}

function readChunkUtf8(fd, offset, length) {
  if (length <= 0) return "";
  const buf = Buffer.alloc(length);
  const bytesRead = fs.readSync(fd, buf, 0, length, offset);
  return buf.subarray(0, bytesRead).toString("utf8");
}

function parseJsonLinesSafe(chunk, dropPartialFirst = false) {
  const rawLines = chunk.split(/\r?\n/);
  const startIdx = dropPartialFirst ? 1 : 0;
  const parsed = [];
  for (let i = startIdx; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line || !line.startsWith("{")) continue;
    try {
      parsed.push(JSON.parse(line));
    } catch {
      // 忽略由于窗口切分造成的残缺行
    }
  }
  return parsed;
}

function deriveFallbackTitle(firstUserText) {
  if (!firstUserText) return "未命名对话";
  const oneLine = firstUserText
    .replace(/^\/[a-z0-9_-]+\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!oneLine) return "未命名对话";
  return oneLine.length > 34 ? `${oneLine.slice(0, 34)}…` : oneLine;
}

/**
 * 轻量读取 transcript.jsonl 首尾（O(1) 磁盘开销），用于：
 * 1) 校验是否顶层主对话（首条 step_index === 0 且 USER_EXPLICIT，自动排除 /btw 侧边提问与 SYSTEM 子代理）
 * 2) 获取最新 step_index、是否刚完成最终 PLANNER_RESPONSE 与真实人机对话时间戳
 */
export function inspectTranscriptSummary(transcriptPath) {
  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    transcriptSummaryCache.delete(transcriptPath);
    return null;
  }
  if (!stat.isFile() || stat.size === 0) {
    transcriptSummaryCache.delete(transcriptPath);
    return null;
  }

  const cached = transcriptSummaryCache.get(transcriptPath);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  ) {
    return { ...cached.summary };
  }

  const fd = fs.openSync(transcriptPath, "r");
  try {
    const headBytes = Math.min(stat.size, 16 * 1024);
    const headText = readChunkUtf8(fd, 0, headBytes);
    const firstNewline = headText.indexOf("\n");
    const firstLineStr = (
      firstNewline >= 0 ? headText.slice(0, firstNewline) : headText
    ).trim();

    let firstStep = null;
    if (firstLineStr.startsWith("{")) {
      try {
        firstStep = JSON.parse(firstLineStr);
      } catch {
        const widerText = readChunkUtf8(fd, 0, Math.min(stat.size, 256 * 1024));
        const nl = widerText.indexOf("\n");
        const line = (nl >= 0 ? widerText.slice(0, nl) : widerText).trim();
        try {
          firstStep = JSON.parse(line);
        } catch {
          firstStep = null;
        }
      }
    }

    if (!firstStep) return null;

    const firstUserText = isExplicitUserStep(firstStep)
      ? cleanUserRequestText(firstStep.content)
      : "";

    const isTopLevelUserConversation =
      firstStep.step_index === 0 &&
      isExplicitUserStep(firstStep) &&
      !/^\/btw(\s|$)/i.test(firstUserText);

    const tailSize = Math.min(stat.size, 64 * 1024);
    const tailOffset = stat.size - tailSize;
    const tailText = readChunkUtf8(fd, tailOffset, tailSize);
    let tailSteps = parseJsonLinesSafe(tailText, tailOffset > 0);

    if (tailSteps.length === 0 && stat.size > tailSize) {
      const biggerSize = Math.min(stat.size, 512 * 1024);
      const biggerOffset = stat.size - biggerSize;
      tailSteps = parseJsonLinesSafe(
        readChunkUtf8(fd, biggerOffset, biggerSize),
        biggerOffset > 0
      );
    }

    const lastStep =
      tailSteps.length > 0 ? tailSteps[tailSteps.length - 1] : firstStep;
    const latestStepIndex =
      typeof lastStep?.step_index === "number" ? lastStep.step_index : 0;

    let lastCompletedPlannerStepIndex = null;
    for (let i = tailSteps.length - 1; i >= 0; i--) {
      if (isFinalPlannerResponseStep(tailSteps[i])) {
        lastCompletedPlannerStepIndex = tailSteps[i].step_index;
        break;
      }
    }

    // 仅以真实人机对话时间（用户显式发话或 AI 最终回复）排序，避免后台静默工具调用抢占焦点
    let lastDialogueStep = null;
    for (let i = tailSteps.length - 1; i >= 0; i--) {
      const s = tailSteps[i];
      if (isExplicitUserStep(s) || isFinalPlannerResponseStep(s)) {
        lastDialogueStep = s;
        break;
      }
    }
    if (!lastDialogueStep) lastDialogueStep = firstStep;

    const isLatestStepReadyPlanner = isFinalPlannerResponseStep(lastStep);
    const latestReadyPlannerStepIndex = isLatestStepReadyPlanner
      ? lastStep.step_index
      : null;

    const lastActivityAtMs = lastStep?.created_at
      ? Date.parse(lastStep.created_at) || stat.mtimeMs
      : stat.mtimeMs;

    const lastDialogueAtMs = lastDialogueStep?.created_at
      ? Date.parse(lastDialogueStep.created_at) || lastActivityAtMs
      : lastActivityAtMs;

    const fallbackTitle = deriveFallbackTitle(firstUserText);

    const summary = {
      isTopLevelUserConversation,
      fallbackTitle,
      latestStepIndex,
      latestReadyPlannerStepIndex,
      lastCompletedPlannerStepIndex,
      turnStatus: isLatestStepReadyPlanner ? "ready" : "running",
      mtimeMs: stat.mtimeMs,
      lastActivityAtMs,
      lastDialogueAtMs,
    };

    if (transcriptSummaryCache.size >= SUMMARY_CACHE_MAX) {
      const oldestKey = transcriptSummaryCache.keys().next().value;
      if (oldestKey) transcriptSummaryCache.delete(oldestKey);
    }
    transcriptSummaryCache.set(transcriptPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      summary,
    });

    return { ...summary };
  } finally {
    fs.closeSync(fd);
  }
}

function buildTurnsFromSteps(steps) {
  const messages = [];
  let userStepCount = 0;
  let sawSystemSinceAssistant = false;

  for (const step of steps) {
    if (step?.source === "SYSTEM") {
      if (messages[messages.length - 1]?.role === "assistant") {
        sawSystemSinceAssistant = true;
      }
      continue;
    }

    if (isExplicitUserStep(step)) {
      const text = cleanUserRequestText(step.content);
      if (!text) continue;
      userStepCount += 1;
      sawSystemSinceAssistant = false;
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "user") {
        prev.text = `${prev.text}\n${text}`;
        prev.stepIndex = step.step_index;
      } else {
        messages.push({
          role: "user",
          stepIndex: step.step_index,
          text,
        });
      }
    } else if (isFinalPlannerResponseStep(step)) {
      const text = cleanModelReplyText(step.content);
      if (!text) continue;
      const prev = messages[messages.length - 1];
      if (prev && prev.role === "assistant") {
        if (sawSystemSinceAssistant) {
          // 后台任务/系统消息唤醒后的新最终回复：直接替换先前的过渡等待废话
          prev.text = text;
          prev.stepIndex = step.step_index;
        } else {
          prev.text = `${prev.text}\n${text}`;
          prev.stepIndex = step.step_index;
        }
      } else {
        messages.push({
          role: "assistant",
          stepIndex: step.step_index,
          text,
        });
      }
      sawSystemSinceAssistant = false;
    }
  }

  const turns = [];
  let currentTurn = null;
  for (const msg of messages) {
    if (msg.role === "user") {
      if (currentTurn) turns.push(currentTurn);
      currentTurn = {
        userStepIndex: msg.stepIndex,
        userText: msg.text,
        assistantStepIndex: null,
        assistantText: "",
      };
    } else if (msg.role === "assistant") {
      if (!currentTurn) {
        currentTurn = {
          userStepIndex: null,
          userText: "",
          assistantStepIndex: msg.stepIndex,
          assistantText: msg.text,
        };
      } else {
        currentTurn.assistantStepIndex = msg.stepIndex;
        currentTurn.assistantText = msg.text;
        turns.push(currentTurn);
        currentTurn = null;
      }
    }
  }
  if (currentTurn) turns.push(currentTurn);

  return { turns, userStepCount };
}

function readInitialUserGoal(fd, fileSize) {
  try {
    const headSize = Math.min(fileSize, 16 * 1024);
    const headText = readChunkUtf8(fd, 0, headSize);
    const steps = parseJsonLinesSafe(headText, false);
    for (const s of steps) {
      if (isExplicitUserStep(s)) {
        const cleaned = cleanUserRequestText(s.content);
        if (cleaned) {
          return truncateSingleMessage(cleaned, 360);
        }
      }
    }
  } catch {
    // 忽略读取首条目标异常
  }
  return "";
}

function collectUserStyleSamples(allTurns, maxSamples = 6) {
  const seen = new Set();
  const shortSamples = [];
  const richSamples = [];
  const maxShort = Math.ceil(maxSamples / 2);
  const maxRich = maxSamples - maxShort;

  for (let i = allTurns.length - 1; i >= 0; i--) {
    const raw = String(allTurns[i]?.userText || "").trim();
    if (!raw || raw.length < 2 || raw.length > 360) continue;
    if (raw.includes("```")) continue;
    if (/^(?:PS\s|\$\s|>|https?:\/\/|Traceback|Error:)/i.test(raw)) continue;

    const normalized = raw
      .replace(/\r\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    const compact =
      normalized.length > 200
        ? `${normalized.slice(0, 198).trimEnd()}…`
        : normalized;
    if (seen.has(compact)) continue;
    seen.add(compact);

    if (compact.length <= 45 && !compact.includes("\n")) {
      if (shortSamples.length < maxShort) shortSamples.push(compact);
    } else if (richSamples.length < maxRich) {
      richSamples.push(compact);
    }

    if (shortSamples.length >= maxShort && richSamples.length >= maxRich) {
      break;
    }
  }

  return [...richSamples, ...shortSamples].slice(0, maxSamples);
}

/**
 * 提取最后一轮 AI 回复的结尾钩子（最后 1~2 个实质段落，<=360 字），作为预测“下一拍顺势接话”的最高权重锚点
 */
export function extractAiClosingHook(assistantText, maxChars = 360) {
  const clean = String(assistantText ?? "").trim();
  if (!clean) return "";
  if (clean.length <= maxChars) return clean;

  const paragraphs = clean
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length > 1) {
    let picked = "";
    for (let i = paragraphs.length - 1; i >= 0; i--) {
      const candidate = picked ? `${paragraphs[i]}\n\n${picked}` : paragraphs[i];
      if (candidate.length <= maxChars) {
        picked = candidate;
      } else if (!picked) {
        picked = paragraphs[i].slice(-maxChars).trimStart();
        break;
      } else {
        break;
      }
    }
    if (picked) return picked;
  }

  return clean.slice(-maxChars).trimStart();
}

const CURRENT_OS_USER_LOWER = (() => {
  try {
    return String(os.userInfo().username || "").toLowerCase();
  } catch {
    return "";
  }
})();

const SENSITIVE_FILENAME_RE =
  /(?:^\.env(?:\.|$)|credentials?|secrets?|id_rsa|id_ed25519|\.(?:pem|key|p12|pfx|kdbx)$|个人背景档案|token.*\.json$)/i;

/**
 * 将绝对路径脱敏为安全相对尾部（最多保留末 2 级路径，严格剥离盘符、用户主目录/用户名，并跳过敏感文件名）
 */
function sanitizeSafeRelativePath(rawPath) {
  if (typeof rawPath !== "string") return "";
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, "");
  if (!trimmed || trimmed.length > 320 || /[\r\n]/.test(trimmed)) return "";
  if (/^https?:\/\//i.test(trimmed)) return "";

  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
  const segments = normalized
    .split("/")
    .map((s) => s.trim())
    .filter(
      (s) =>
        Boolean(s) &&
        s !== "." &&
        s !== ".." &&
        !/^[a-z]:$/i.test(s)
    );
  if (segments.length === 0) return "";

  const leaf = segments[segments.length - 1];
  // 跳过明显敏感文件名，绝不发送给模型
  if (SENSITIVE_FILENAME_RE.test(leaf)) {
    return "";
  }
  // 仅保留像文件名的末段（含扩展名或常见无后缀项目文件）
  if (
    !/\.[a-z0-9]{1,8}$/i.test(leaf) &&
    !/^(?:Dockerfile|Makefile|LICENSE|README|CHANGELOG)$/i.test(leaf)
  ) {
    return "";
  }

  const tail = segments.slice(-2);
  if (tail.length === 2) {
    const parent = tail[0];
    const grandParent =
      segments.length >= 3 ? segments[segments.length - 3] : "";
    const parentIsSensitiveOrUser =
      /^(?:users|home|appdata|temp|tmp|program files|desktop|documents|downloads)$/i.test(
        parent
      ) ||
      /^(?:users|home)$/i.test(grandParent) ||
      (CURRENT_OS_USER_LOWER && parent.toLowerCase() === CURRENT_OS_USER_LOWER);
    if (parentIsSensitiveOrUser) {
      return leaf;
    }
  }
  return tail.join("/");
}

const EDIT_TOOL_RE = /edit|write|replace|patch|multi_edit/i;
const EXEC_TOOL_RE = /run_command|shell|terminal|exec|powershell/i;

const EXE_TOKEN = (namePattern) =>
  `(?:(?:[^\\s'"\`;|&()]*[\\\\/])?${namePattern}|'[^'\\r\\n]*[\\\\/]${namePattern}'|"[^"\\r\\n]*[\\\\/]${namePattern}")`;

// 线性时间匹配 uv run 中间标志（值 token 禁止以 '-' 开头，彻底杜绝指数回溯）
const UV_RUN_FLAGS =
  "(?:[ \\t]+(?:--(?:extra|group|python|with|directory|package|project|only-group|no-group|from|index|default-index|env-file)[ \\t]+[^-\\s;&|][^\\s;&|]*|--[a-z0-9-]+(?:=[^\\s;&|]+)?|-[Cpwe][ \\t]+[^-\\s;&|][^\\s;&|]*|-[a-zA-Z]+))*";

const VERIFY_COMMAND_RE = new RegExp(
  "(?:^|&&|\\|\\||[;&|\\r\\n])[ \\t]*" +
    "(?:[A-Za-z_][A-Za-z0-9_]*=[^\\s;&|]+[ \\t]+)*" +
    "(?:&[ \\t]*)?" +
    "(?:" +
    [
      `${EXE_TOKEN("(?:npm|pnpm|yarn|bun)(?:\\.(?:cmd|exe))?")}[ \\t]+(?:run[ \\t]+)?(?:test|build|lint|check|typecheck|verify)(?:[:_-][a-z0-9_.-]+)?\\b`,
      `${EXE_TOKEN("(?:npx|pnpx)(?:\\.(?:cmd|exe))?")}[ \\t]+(?:--?(?:y|yes|no-install)[ \\t]+)?(?:tsc|vitest|jest|playwright|eslint|biome|svelte-check|next[ \\t]+build)\\b`,
      `${EXE_TOKEN("uv(?:\\.exe)?")}[ \\t]+run${UV_RUN_FLAGS}[ \\t]+(?:pytest|ruff|mypy|vulture|python(?:3(?:\\.\\d+)?)?(?:\\.exe)?|-m[ \\t]+(?:pytest|unittest|mypy|ruff|vulture)|[\\w.-]+[ \\t]+verify(?:-[a-z0-9-]+)?)\\b`,
      `${EXE_TOKEN("node(?:\\.exe)?")}[ \\t]+--(?:test|check)\\b`,
      `${EXE_TOKEN("python(?:3(?:\\.\\d+)?)?(?:\\.exe)?")}[ \\t]+-m[ \\t]+(?:pytest|unittest|mypy|ruff|vulture)\\b`,
      `${EXE_TOKEN("dotnet(?:\\.exe)?")}[ \\t]+test\\b`,
      `${EXE_TOKEN("cargo(?:\\.exe)?")}[ \\t]+(?:test|check|build)\\b`,
      `${EXE_TOKEN("go(?:\\.exe)?")}[ \\t]+test\\b`,
      `${EXE_TOKEN("(?:pytest|vitest|jest|mocha|tsc|eslint|ruff|mypy|vulture|ctest)(?:\\.(?:cmd|exe))?")}(?=$|[ \\t;&|\\r\\n])`,
    ].join("|") +
    ")",
  "i"
);

/**
 * 解包 Antigravity transcript.jsonl 中被 JSON 字符串二次编码的 tool_calls[].args 值；
 * 已解包字符串、数组或对象则原样返回以兼容单测与历史数据。
 */
export function unwrapTranscriptArgValue(raw) {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (trimmed.length < 2) return raw;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  const looksJsonEncoded =
    (first === '"' && last === '"') ||
    (first === "[" && last === "]") ||
    (first === "{" && last === "}");
  if (!looksJsonEncoded) return raw;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

const PURE_DOC_OR_STATIC_EXT_RE =
  /\.(?:md|mdx|txt|rst|adoc|org|png|jpg|jpeg|webp|gif|svg|ico|mp3|wav|mp4|mov|pdf|docx|xlsx|pptx|csv)$/i;
const PURE_DOC_BASENAME_RE =
  /^(?:readme|changelog|license|notice|contributing|authors)$/i;
const EPHEMERAL_SCRATCH_PATH_RE =
  /\.gemini\/antigravity\/brain\/[^/]+\/scratch(?:\/|$)/i;
const SYSTEM_GENERATED_PATH_RE = /\/\.system_generated(?:\/|$)/i;

/**
 * 判断路径是否为纯文档或静态素材（编辑这类文件不应触发「未跑测」代码验证告警）
 */
export function isPureDocOrStaticAsset(filePath) {
  if (typeof filePath !== "string") return false;
  const normalized = filePath.trim().replace(/\\/g, "/");
  if (!normalized) return false;
  const leaf = normalized.split("/").pop() || "";
  if (!leaf) return false;
  return PURE_DOC_OR_STATIC_EXT_RE.test(leaf) || PURE_DOC_BASENAME_RE.test(leaf);
}

/**
 * 判断原始绝对路径是否属于对话级临时草稿目录或系统生成目录（绝不误伤独立仓库代码目录）
 */
export function isEphemeralScratchPath(rawAbsPath) {
  if (typeof rawAbsPath !== "string") return false;
  const normalized = rawAbsPath.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  if (!normalized) return false;
  return (
    EPHEMERAL_SCRATCH_PATH_RE.test(normalized) ||
    SYSTEM_GENERATED_PATH_RE.test(normalized)
  );
}

function classifyToolKind(toolName) {
  const n = String(toolName || "").toLowerCase();
  if (!n) return "";
  if (EDIT_TOOL_RE.test(n)) return "修改文件";
  if (EXEC_TOOL_RE.test(n)) return "执行命令";
  if (/read_file|grep|find|search_code|list_dir/.test(n)) return "只读查证";
  if (/browser|click|navigate|screenshot/.test(n)) return "浏览器操作";
  if (/search_web|search_docs|get_doc/.test(n)) return "查文档/网页";
  if (/subagent|swarm|workflow/.test(n)) return "调度代理";
  return "";
}

function attachNonEnumerableSignalPaths(
  result,
  rawPathsForGitOnly,
  editedRawPathsForUiOnly
) {
  Object.defineProperty(result, "_rawPathsForGitOnly", {
    value: rawPathsForGitOnly,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(result, "_editedRawPathsForUiOnly", {
    value: editedRawPathsForUiOnly,
    enumerable: false,
    configurable: true,
  });
  return result;
}

function cloneExecutionSignals(signals) {
  if (!signals || typeof signals !== "object") return null;
  const cloned = {
    touchedFiles: Array.isArray(signals.touchedFiles)
      ? [...signals.touchedFiles]
      : [],
    editedFiles: Array.isArray(signals.editedFiles)
      ? [...signals.editedFiles]
      : [],
    verifiableEditedFiles: Array.isArray(signals.verifiableEditedFiles)
      ? [...signals.verifiableEditedFiles]
      : [],
    toolKinds: Array.isArray(signals.toolKinds) ? [...signals.toolKinds] : [],
    hadToolError: Boolean(signals.hadToolError),
    hasPendingSteps: Boolean(signals.hasPendingSteps),
    ranVerifyCommand: Boolean(signals.ranVerifyCommand),
  };
  const rawGitPaths = Array.isArray(signals._rawPathsForGitOnly)
    ? [...signals._rawPathsForGitOnly]
    : [];
  const rawUiPaths = Array.isArray(signals._editedRawPathsForUiOnly)
    ? [...signals._editedRawPathsForUiOnly]
    : [];
  return attachNonEnumerableSignalPaths(cloned, rawGitPaths, rawUiPaths);
}

/**
 * 零隐私泄露的轻量执行态提取：
 * 仅从最后一轮（最近一次 USER_EXPLICIT 之后）的工具步骤中提取：
 * 1) 触达的脱敏相对文件名（touchedFiles <=6）、实际修改文件（editedFiles <=6）与实质代码/配置文件（verifiableEditedFiles <=6）
 * 2) 抽象工具类别（<=4 个）
 * 3) 是否运行过测试/构建/检查命令（ranVerifyCommand 仅布尔值，绝不保存或透出命令行原文）
 * 4) 是否存在未完成 checklist 或尾端未恢复的工具执行失败标记
 * 5) 非枚举 _rawPathsForGitOnly（本机只读 Git 用）与 _editedRawPathsForUiOnly（<=3 个最新非敏感绝对路径，仅供本机 UI 侧栏预览）
 */
export function extractLatestTurnExecutionSignals(steps) {
  const touchedFiles = [];
  const seenFiles = new Set();
  const editedFiles = [];
  const seenEditedFiles = new Set();
  const verifiableEditedFiles = [];
  const seenVerifiableEditedFiles = new Set();
  const rawPathsForGitOnly = [];
  const allRawPaths = [];
  const allEditedRawPaths = [];
  const editedRawPathsForUiOnly = [];
  const toolKinds = [];
  const seenKinds = new Set();
  let hadToolError = false;
  let latestWaveHadError = false;
  let waveRanVerify = false;
  let lastVerifyFailed = false;
  let hasPendingSteps = false;
  let ranVerifyCommand = false;

  const makeSignalsResult = () => {
    const result = {
      touchedFiles,
      editedFiles,
      verifiableEditedFiles,
      toolKinds,
      hadToolError,
      hasPendingSteps,
      ranVerifyCommand,
    };
    return attachNonEnumerableSignalPaths(
      result,
      rawPathsForGitOnly,
      editedRawPathsForUiOnly
    );
  };

  if (!Array.isArray(steps) || steps.length === 0) {
    return makeSignalsResult();
  }

  let lastUserIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (isExplicitUserStep(steps[i])) {
      lastUserIdx = i;
      break;
    }
  }
  const slice = lastUserIdx >= 0 ? steps.slice(lastUserIdx + 1) : steps.slice(-12);

  const PATH_KEYS = new Set([
    "path",
    "targetfile",
    "filepath",
    "file_path",
    "absolutepath",
    "scriptpath",
  ]);
  const COMMAND_KEYS = new Set([
    "commandline",
    "command_line",
    "command",
    "cmd",
    "script",
  ]);

  for (const step of slice) {
    if (!step || typeof step !== "object") continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length > 0) {
      if (waveRanVerify && !latestWaveHadError) {
        lastVerifyFailed = false;
      }
      latestWaveHadError = false;
      waveRanVerify = false;
    }

    for (const tc of calls) {
      const name = String(tc?.name || "");
      const isEditTool = EDIT_TOOL_RE.test(name);
      const isExecTool = EXEC_TOOL_RE.test(name);
      const kind = classifyToolKind(name);
      if (kind && !seenKinds.has(kind) && toolKinds.length < 4) {
        seenKinds.add(kind);
        toolKinds.push(kind);
      }

      const rawArgs = tc?.args ?? tc?.arguments;
      const args =
        typeof rawArgs === "string"
          ? unwrapTranscriptArgValue(rawArgs)
          : rawArgs;
      if (args && typeof args === "object") {
        if (name.toLowerCase() === "update_steps") {
          const stepsArg = unwrapTranscriptArgValue(args.steps);
          if (Array.isArray(stepsArg)) {
            hasPendingSteps = stepsArg.some(
              (s) => s?.status === "pending" || s?.status === "in_progress"
            );
          }
        }
        for (const [k, rawVal] of Object.entries(args)) {
          const v = unwrapTranscriptArgValue(rawVal);
          if (typeof v !== "string") continue;
          const keyLower = k.toLowerCase();

          if (
            isExecTool &&
            (!ranVerifyCommand || !waveRanVerify) &&
            COMMAND_KEYS.has(keyLower)
          ) {
            if (VERIFY_COMMAND_RE.test(v)) {
              ranVerifyCommand = true;
              waveRanVerify = true;
            }
          }

          if (PATH_KEYS.has(keyLower)) {
            const trimmedPath = v.trim().replace(/^["']|["']$/g, "");
            if (trimmedPath && !/^https?:\/\//i.test(trimmedPath)) {
              allRawPaths.push(trimmedPath);
            }
            const safe = sanitizeSafeRelativePath(v);
            if (safe && touchedFiles.length < 6 && !seenFiles.has(safe)) {
              seenFiles.add(safe);
              touchedFiles.push(safe);
            }
            if (isEditTool && safe) {
              if (editedFiles.length < 6 && !seenEditedFiles.has(safe)) {
                seenEditedFiles.add(safe);
                editedFiles.push(safe);
              }
              const isVerifiableEdit =
                !isPureDocOrStaticAsset(safe) &&
                (!trimmedPath || !isEphemeralScratchPath(trimmedPath));
              if (isVerifiableEdit) {
                // 在先前验证命令之后又改动了代码/配置文件，则旧验证失效，须重新跑测
                ranVerifyCommand = false;
                if (
                  verifiableEditedFiles.length < 6 &&
                  !seenVerifiableEditedFiles.has(safe)
                ) {
                  seenVerifiableEditedFiles.add(safe);
                  verifiableEditedFiles.push(safe);
                }
              }
              if (
                trimmedPath &&
                !/^https?:\/\//i.test(trimmedPath) &&
                !/[\r\n]/.test(trimmedPath) &&
                path.isAbsolute(trimmedPath) &&
                !isEphemeralScratchPath(trimmedPath)
              ) {
                const leaf = path.basename(trimmedPath);
                if (leaf && !SENSITIVE_FILENAME_RE.test(leaf)) {
                  allEditedRawPaths.push(trimmedPath);
                }
              }
            }
          }
        }
      }
    }

    if (step.status && /ERROR|FAILED/i.test(String(step.status))) {
      latestWaveHadError = true;
      if (waveRanVerify) {
        lastVerifyFailed = true;
      }
    }
  }

  if (waveRanVerify && !latestWaveHadError) {
    lastVerifyFailed = false;
  }
  hadToolError = Boolean(latestWaveHadError || lastVerifyFailed);

  const seenDirs = new Set();
  for (let i = allRawPaths.length - 1; i >= 0; i--) {
    const rawPath = allRawPaths[i];
    const normalizedDir = path.dirname(rawPath).replace(/\\/g, "/");
    const dirKey = (
      normalizedDir.length > 1
        ? normalizedDir.replace(/\/+$/, "")
        : normalizedDir
    ).toLowerCase();
    if (seenDirs.has(dirKey)) continue;
    seenDirs.add(dirKey);
    rawPathsForGitOnly.push(rawPath);
    if (rawPathsForGitOnly.length >= 8) break;
  }

  const seenEditedRaw = new Set();
  const nonVerifiableEditedRawPaths = [];
  for (let i = allEditedRawPaths.length - 1; i >= 0; i--) {
    const rawPath = allEditedRawPaths[i];
    const normKey = rawPath.replace(/\\/g, "/").toLowerCase();
    if (seenEditedRaw.has(normKey)) continue;
    seenEditedRaw.add(normKey);
    if (!isPureDocOrStaticAsset(rawPath) && !isEphemeralScratchPath(rawPath)) {
      if (editedRawPathsForUiOnly.length < 3) {
        editedRawPathsForUiOnly.push(rawPath);
      }
    } else {
      nonVerifiableEditedRawPaths.push(rawPath);
    }
  }
  for (const rawPath of nonVerifiableEditedRawPaths) {
    if (editedRawPathsForUiOnly.length >= 3) break;
    editedRawPathsForUiOnly.push(rawPath);
  }

  return makeSignalsResult();
}

function setRadarInputsCache(resolvedPath, entry) {
  if (radarInputsCache.has(resolvedPath)) {
    radarInputsCache.delete(resolvedPath);
  } else if (radarInputsCache.size >= RADAR_INPUTS_CACHE_MAX) {
    const oldestKey = radarInputsCache.keys().next().value;
    if (oldestKey !== undefined) radarInputsCache.delete(oldestKey);
  }
  radarInputsCache.set(resolvedPath, entry);
}

/**
 * 轻量缓存读尾（<= 128 KB）：仅用于当前活跃会话的 0ms 本地闭环雷达，文件未变化时零磁盘 I/O
 */
export function inspectLatestTurnRadarInputs(transcriptPath) {
  if (!transcriptPath) return null;
  const resolvedPath = path.resolve(transcriptPath);
  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch {
    radarInputsCache.delete(resolvedPath);
    return null;
  }
  if (!stat.isFile() || stat.size === 0) {
    radarInputsCache.delete(resolvedPath);
    return null;
  }

  const cached = radarInputsCache.get(resolvedPath);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.ino === stat.ino
  ) {
    return {
      executionSignals: cloneExecutionSignals(cached.executionSignals),
      aiClosingHook: cached.aiClosingHook,
    };
  }

  const fd = fs.openSync(resolvedPath, "r");
  try {
    const readSize = Math.min(stat.size, RADAR_TAIL_BYTES);
    const offset = stat.size - readSize;
    const chunk = readChunkUtf8(fd, offset, readSize);
    let steps = parseJsonLinesSafe(chunk, offset > 0);
    if (steps.length === 0 && stat.size > RADAR_TAIL_BYTES) {
      const biggerSize = Math.min(stat.size, 512 * 1024);
      const biggerOffset = stat.size - biggerSize;
      steps = parseJsonLinesSafe(
        readChunkUtf8(fd, biggerOffset, biggerSize),
        biggerOffset > 0
      );
    }
    const executionSignals = extractLatestTurnExecutionSignals(steps);

    let aiClosingHook = "";
    for (let i = steps.length - 1; i >= 0; i--) {
      if (isFinalPlannerResponseStep(steps[i])) {
        const cleaned = cleanModelReplyText(steps[i].content);
        if (cleaned) {
          aiClosingHook = extractAiClosingHook(cleaned, 360);
          break;
        }
      }
    }

    setRadarInputsCache(resolvedPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino,
      executionSignals,
      aiClosingHook,
    });

    return {
      executionSignals: cloneExecutionSignals(executionSignals),
      aiClosingHook,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 隐私裁剪核心函数（尾部逆向分块读取，避免长对话全量读盘卡住事件循环）：
 * 只提取最近 maxTurns（默认 5）轮的「用户显式消息 + AI 最终回复纯文本」
 * 剔除 tool_calls 参数、GENERIC 终端/文件输出、thinking 思维链、SYSTEM_MESSAGE 系统提示与元数据块
 */
export function extractRecentDialogueTurns(
  transcriptPath,
  { maxTurns = MAX_TURNS, maxCharsPerMessage = MAX_CHARS_PER_MESSAGE } = {}
) {
  const stat = fs.statSync(transcriptPath);
  const windowSizes = [INITIAL_TAIL_BYTES, EXPANDED_TAIL_BYTES, stat.size];

  const fd = fs.openSync(transcriptPath, "r");
  let bestResult = { turns: [], userStepCount: 0 };
  let lastWindowSteps = [];
  let bytesReadWindow = 0;
  let initialUserGoal = "";

  try {
    initialUserGoal = readInitialUserGoal(fd, stat.size);
    for (const targetSize of windowSizes) {
      const readSize = Math.min(stat.size, targetSize);
      const offset = stat.size - readSize;
      const chunk = readChunkUtf8(fd, offset, readSize);
      const steps = parseJsonLinesSafe(chunk, offset > 0);
      bestResult = buildTurnsFromSteps(steps);
      lastWindowSteps = steps;
      bytesReadWindow = readSize;

      // 凑够 maxTurns + 1 个用户提问或已读到文件头即停止扩读
      if (offset === 0 || bestResult.userStepCount >= maxTurns + 1) {
        break;
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  const userStyleSamples = collectUserStyleSamples(bestResult.turns, 6);
  const executionSignals = extractLatestTurnExecutionSignals(lastWindowSteps);
  const rawRecentTurns = bestResult.turns.slice(-maxTurns);
  const latestRawAssistantText =
    rawRecentTurns[rawRecentTurns.length - 1]?.assistantText || "";
  const aiClosingHook = extractAiClosingHook(latestRawAssistantText, 360);
  const latestAssistantMaxChars = Math.max(maxCharsPerMessage, 2200);
  const olderAssistantMaxChars = Math.min(maxCharsPerMessage, 800);

  const recentTurns = rawRecentTurns.map((t, idx) => {
    const isLatestTurn = idx === rawRecentTurns.length - 1;
    const userText = t.userText
      ? truncateSingleMessage(t.userText, maxCharsPerMessage)
      : "";
    const assistantText = t.assistantText
      ? isLatestTurn
        ? truncateTailHeavy(t.assistantText, latestAssistantMaxChars)
        : truncateSingleMessage(t.assistantText, olderAssistantMaxChars)
      : "";
    return {
      userStepIndex: t.userStepIndex,
      userText,
      assistantStepIndex: t.assistantStepIndex,
      assistantText,
    };
  });

  const lastAssistantStepIndex =
    [...recentTurns]
      .reverse()
      .find((t) => typeof t.assistantStepIndex === "number")
      ?.assistantStepIndex ?? null;
  const lastUserStepIndex =
    [...recentTurns]
      .reverse()
      .find((t) => typeof t.userStepIndex === "number")
      ?.userStepIndex ?? null;
  const latestRawUserText =
    rawRecentTurns[rawRecentTurns.length - 1]?.userText || "";

  return {
    turns: recentTurns,
    initialUserGoal,
    userStyleSamples,
    aiClosingHook,
    executionSignals,
    latestRawUserText,
    totalTurnsFound: bestResult.turns.length,
    lastAssistantStepIndex,
    lastUserStepIndex,
    bytesRead: bytesReadWindow,
  };
}

export function buildDialogueContextBlock(turns) {
  return turns
    .map((t, idx) => {
      const parts = [`【第 ${idx + 1} 轮】`];
      if (t.userText) parts.push(`我（用户）：${t.userText}`);
      if (t.assistantText) {
        parts.push(`AI 助手：${t.assistantText}`);
      } else if (idx === turns.length - 1 && t.userText) {
        // 半轮未回复保护：防止预测模型把角色搞混
        parts.push("AI 助手：（正在执行工具或思考中，尚未给出最终回复）");
      }
      return parts.join("\n");
    })
    .join("\n\n");
}
