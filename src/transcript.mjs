import fs from "node:fs";

export const MAX_TURNS = 5;
export const MAX_CHARS_PER_MESSAGE = 1200;

const INITIAL_TAIL_BYTES = 256 * 1024;
const EXPANDED_TAIL_BYTES = 1024 * 1024;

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
    return null;
  }
  if (!stat.isFile() || stat.size === 0) return null;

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

    return {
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
  const samples = [];
  for (let i = allTurns.length - 1; i >= 0; i--) {
    const raw = String(allTurns[i]?.userText || "").trim();
    if (!raw || raw.length < 2 || raw.length > 64) continue;
    if (raw.includes("\n") || raw.includes("```")) continue;
    if (/^(?:\/|PS\s|\$\s|>|https?:\/\/)/i.test(raw)) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    samples.push(raw);
    if (samples.length >= maxSamples) break;
  }
  return samples;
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
  const rawRecentTurns = bestResult.turns.slice(-maxTurns);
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

  return {
    turns: recentTurns,
    initialUserGoal,
    userStyleSamples,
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
